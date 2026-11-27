import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentKind,
  AgentLensSummary,
  AttentionMetrics,
  ContextItem,
  McpToolInfo,
  ScanReport,
  ScanSummary,
  ScopeKind,
  TelemetrySummary,
} from '../types.js';
import { auditScan, type ParseIssue } from './auditor.js';
import { probeMcpServer, type McpServerConfig } from './mcpInspector.js';
import { parseFrontmatter, parseJsonc } from './parsers.js';
import { loadWorkspaceProfile } from './profile.js';
import { findSplitCandidates, listSplitBackups } from './splitter.js';
import { detectWorkspaceStack, inferDomainTags } from './stackDetector.js';
import { scanLocalSessionTelemetry } from './telemetry.js';
import { estimateTokens } from './tokenizer.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'target',
  '.venv',
  'venv',
]);

const ANTIGRAVITY_RULE_BYTE_CAP = 24_000;
const MCP_SERVER_ESTIMATED_TOKENS = 800;
// shortcut: unprobed servers have unknown tool names; assume ~10 names at ~8 tokens. Probe for real numbers.
const MCP_SERVER_DEFERRED_ESTIMATE = 80;

export interface ScanOptions {
  workspaceRoot: string;
  includeGlobal?: boolean;
  homeDir?: string;
}

export interface AsyncScanOptions extends ScanOptions {
  probeMcp?: boolean;
  /** Spawn MCP servers declared inside the workspace (e.g. .mcp.json). Off by default: a cloned repo must not run commands on scan. */
  trustWorkspaceMcp?: boolean;
}

const UNTRUSTED_WORKSPACE_MCP = 'Not probed: workspace MCP is untrusted (pass --trust-workspace to spawn it)';

interface PendingMcpProbe {
  itemId: string;
  isPlugin: boolean;
  scope: ScopeKind;
  serverName: string;
  config: McpServerConfig;
}

function safeReadText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

function hasUnclosedFrontmatter(raw: string): boolean {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return false;
  const lines = normalized.split('\n');
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') return false;
  }
  return true;
}

function safeStatBytes(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\r\n/g, '\n').split('\n').length;
}

function readDirEntries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function stripFences(md: string): string {
  return md.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '');
}

const IMPERATIVE_RE =
  /(?<![\p{L}\p{N}_])(must|never|always|do\s+not|don't|strictly|required|forbidden|asla|kesinlikle|her\s+zaman|zorunlu|gerekir|kullanma|yapma|ekleme|yazma|karıştırma|dokunmaz|sakın|yalnız(?:ca)?)(?![\p{L}\p{N}_])/giu;

const FLUFF_LINE_RE =
  /\b(write\s+clean(?:\s+and\s+maintainable)?\s+code|follow\s+best\s+practices|keep\s+(?:the\s+)?code\s+clean(?:\s+and\s+readable)?|avoid\s+(?:introducing\s+)?bugs|be\s+helpful(?:\s+and\s+concise)?|write\s+modular\s+code|write\s+high[- ]quality\s+code|ensure\s+code\s+quality|temiz\s+kod\s+yaz)\b/i;

function analyzeRuleDirectives(raw: string): {
  imperativeCount: number;
  fluffCount: number;
  fluffTokens: number;
} {
  const clean = stripFences(raw);
  const impMatches = clean.match(IMPERATIVE_RE);
  const imperativeCount = impMatches ? impMatches.length : 0;

  let fluffCount = 0;
  let fluffTokens = 0;
  for (const line of clean.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.length > 140) continue;
    if (FLUFF_LINE_RE.test(trimmed)) {
      fluffCount++;
      fluffTokens += estimateTokens(trimmed);
    }
  }

  return { imperativeCount, fluffCount, fluffTokens };
}

function isInsideRoot(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedCand = path.resolve(candidate);
  const rel = path.relative(resolvedRoot, resolvedCand);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveAtImports(
  rulePath: string,
  raw: string,
  allowedRoots: string[],
  visited: Set<string>,
  depth = 0,
): {
  importedTokens: number;
  imports: string[];
  missingImports: string[];
} {
  if (depth >= 2) {
    return { importedTokens: 0, imports: [], missingImports: [] };
  }

  const clean = stripFences(raw);
  const importRe = /(?:^|\s)@([A-Za-z0-9_./-]+\.(?:md|txt|json|yaml|yml))\b/g;
  const imports: string[] = [];
  const missingImports: string[] = [];
  let importedTokens = 0;

  const baseDir = path.dirname(rulePath);
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(clean)) !== null) {
    const ref = m[1];
    // Try relative to rule file directory first, then workspace/allowed roots
    const candidates = [
      path.resolve(baseDir, ref),
      ...allowedRoots.map((r) => path.resolve(r, ref)),
    ];

    let foundPath: string | null = null;
    for (const cand of candidates) {
      if (allowedRoots.some((r) => isInsideRoot(r, cand)) && fs.existsSync(cand)) {
        foundPath = cand;
        break;
      }
    }

    if (!foundPath) {
      if (!missingImports.includes(ref)) missingImports.push(ref);
      continue;
    }

    if (visited.has(foundPath)) continue;
    visited.add(foundPath);
    imports.push(ref);

    const text = safeReadText(foundPath);
    if (text) {
      importedTokens += estimateTokens(text);
      const nested = resolveAtImports(foundPath, text, allowedRoots, visited, depth + 1);
      importedTokens += nested.importedTokens;
      imports.push(...nested.imports);
      missingImports.push(...nested.missingImports);
    }
  }

  return { importedTokens, imports, missingImports };
}

interface PluginManifest {
  name?: string;
  displayName?: string;
  description?: string;
  disabled?: boolean;
}

function loadPluginManifest(pluginDir: string): PluginManifest | null {
  const candidates = [
    path.join(pluginDir, 'plugin.json'),
    path.join(pluginDir, '.antigravity-plugin', 'plugin.json'),
    path.join(pluginDir, '.gemini-plugin', 'plugin.json'),
  ];
  for (const p of candidates) {
    const raw = safeReadText(p);
    if (raw) {
      const parsed = parseJsonc<PluginManifest>(raw);
      if (parsed) return parsed;
    }
  }
  return null;
}

function measureSkillFile(skillFilePath: string): {
  name: string;
  description: string;
  startupTokens: number;
  lazyTokens: number;
  bytes: number;
  lines: number;
} | null {
  const raw = safeReadText(skillFilePath);
  if (raw === null) return null;

  const { data, body } = parseFrontmatter(raw);
  const folderName = path.basename(path.dirname(skillFilePath));
  const name = typeof data.name === 'string' && data.name ? data.name : folderName;
  const description = typeof data.description === 'string' ? data.description : '';

  const startupTokens = estimateTokens(`${name}: ${description}`) + 14;
  const lazyTokens = estimateTokens(body);

  return {
    name,
    description,
    startupTokens,
    lazyTokens,
    bytes: Buffer.byteLength(raw, 'utf8'),
    lines: countLines(raw),
  };
}

function measurePluginDirectory(
  pluginPath: string,
  dirName: string,
  scope: ScopeKind,
  enabled: boolean,
  idPrefix: string,
  pendingProbes: PendingMcpProbe[],
): ContextItem {
  const manifest = loadPluginManifest(pluginPath);
  const name = manifest?.displayName || manifest?.name || dirName;
  const description = manifest?.description || '';

  let startupTokens = 0;
  let lazyTokens = 0;
  let bytes = 0;
  let lines = 0;
  let skillCount = 0;
  let ruleCount = 0;
  let mcpCount = 0;
  let imperativeCount = 0;
  const skillNames: string[] = [];

  const skillsDir = path.join(pluginPath, 'skills');
  for (const entry of readDirEntries(skillsDir)) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(skillsDir, entry.name, 'SKILL.md');
    const measured = measureSkillFile(skillMd);
    if (!measured) continue;
    skillCount++;
    skillNames.push(measured.name);
    startupTokens += measured.startupTokens;
    lazyTokens += measured.lazyTokens;
    bytes += measured.bytes;
    lines += measured.lines;
  }

  const rulesDir = path.join(pluginPath, 'rules');
  for (const entry of readDirEntries(rulesDir)) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    const rulePath = path.join(rulesDir, entry.name);
    const raw = safeReadText(rulePath);
    if (raw === null) continue;
    ruleCount++;
    const rawBytes = Buffer.byteLength(raw, 'utf8');
    const effective =
      rawBytes > ANTIGRAVITY_RULE_BYTE_CAP
        ? Buffer.from(raw, 'utf8').subarray(0, ANTIGRAVITY_RULE_BYTE_CAP).toString('utf8')
        : raw;
    startupTokens += estimateTokens(effective);
    imperativeCount += analyzeRuleDirectives(effective).imperativeCount;
    bytes += rawBytes;
    lines += countLines(raw);
  }

  const itemId = `${idPrefix}:plugin:${dirName}`;
  const mcpPath = path.join(pluginPath, 'mcp_config.json');
  const mcpRaw = safeReadText(mcpPath);
  if (mcpRaw) {
    const parsed = parseJsonc<{ mcpServers?: Record<string, McpServerConfig> }>(mcpRaw);
    const entries = parsed?.mcpServers ? Object.entries(parsed.mcpServers) : [];
    const activeEntries = entries.filter(([, cfg]) => cfg?.disabled !== true);
    if (activeEntries.length > 0) {
      mcpCount = activeEntries.length;
      startupTokens += mcpCount * MCP_SERVER_ESTIMATED_TOKENS;
      bytes += safeStatBytes(mcpPath);
      lines += countLines(mcpRaw);
      if (enabled) {
        for (const [sName, cfg] of activeEntries) {
          pendingProbes.push({
            itemId,
            isPlugin: true,
            scope,
            serverName: sName,
            config: cfg ?? {},
          });
        }
      }
    }
  }

  const domainTags = inferDomainTags(
    `${dirName} ${name} ${skillNames.join(' ')}`,
    description,
  );

  return {
    id: itemId,
    name,
    agent: 'antigravity',
    category: 'plugin',
    scope,
    path: pluginPath,
    enabled,
    startupTokens,
    lazyTokens,
    bytes,
    lines,
    domainTags,
    meta: {
      pluginDir: dirName,
      skillCount,
      ruleCount,
      mcpCount,
      description,
      customLink: scope === 'global' ? `customization://${dirName}` : undefined,
      estimated: mcpCount > 0,
      imperativeCount,
    },
  };
}

function scanMcpConfigFile(
  mcpPath: string,
  agent: AgentKind,
  scope: ScopeKind,
  label: string,
  items: ContextItem[],
  pendingProbes: PendingMcpProbe[],
): void {
  const raw = safeReadText(mcpPath);
  if (!raw) return;
  const parsed = parseJsonc<{ mcpServers?: Record<string, McpServerConfig> }>(raw);
  const serverEntries = parsed?.mcpServers ? Object.entries(parsed.mcpServers) : [];
  if (serverEntries.length === 0) return;

  for (const [serverName, cfg] of serverEntries) {
    const enabled = cfg?.disabled !== true;
    const id = `${scope}:mcp:${agent}:${serverName}`;
    items.push({
      id,
      name: `${label}: ${serverName}`,
      agent: agent === 'mcp' ? 'mcp' : agent,
      category: 'mcp',
      scope,
      path: mcpPath,
      enabled,
      startupTokens: MCP_SERVER_ESTIMATED_TOKENS,
      lazyTokens: 0,
      bytes: Buffer.byteLength(raw, 'utf8'),
      lines: countLines(raw),
      domainTags: inferDomainTags(serverName, 'mcp server'),
      meta: {
        description: 'Estimated MCP tool schema overhead (~800 tokens/server)',
        estimated: true,
        alwaysLoad: typeof cfg?.alwaysLoad === 'boolean' ? cfg.alwaysLoad : undefined,
        deferredTokens: MCP_SERVER_DEFERRED_ESTIMATE,
      },
    });
    if (enabled) {
      pendingProbes.push({
        itemId: id,
        isPlugin: false,
        scope,
        serverName,
        config: cfg ?? {},
      });
    }
  }
}

function scanRuleFile(
  filePath: string,
  name: string,
  agent: AgentKind,
  scope: ScopeKind,
  items: ContextItem[],
  allowedImportRoots: string[],
  options: { capBytes?: number; scopedSubdir?: boolean } = {},
): void {
  const raw = safeReadText(filePath);
  if (raw === null) return;

  const totalBytes = Buffer.byteLength(raw, 'utf8');
  const totalLines = countLines(raw);
  const capBytes = options.capBytes;
  const isTruncated = Boolean(capBytes && totalBytes > capBytes);
  const effective = isTruncated && capBytes
    ? Buffer.from(raw, 'utf8').subarray(0, capBytes).toString('utf8')
    : raw;

  const truncatedBytes = isTruncated && capBytes ? totalBytes - capBytes : 0;
  const truncatedLines = isTruncated ? Math.max(1, totalLines - countLines(effective)) : 0;

  let startupTokens = estimateTokens(effective);
  let lazyTokens = 0;
  let conditional = false;
  let alwaysApply = true;
  let globs: string | undefined;

  let imports: string[] = [];
  let missingImports: string[] = [];

  if (path.basename(filePath).toUpperCase() === 'CLAUDE.MD') {
    const resolved = resolveAtImports(
      filePath,
      effective,
      allowedImportRoots,
      new Set([path.resolve(filePath)]),
    );
    startupTokens += resolved.importedTokens;
    imports = resolved.imports;
    missingImports = resolved.missingImports;
  }

  if (filePath.toLowerCase().endsWith('.mdc')) {
    const { data } = parseFrontmatter(raw);
    const hasGlobs = typeof data.globs === 'string' && data.globs.trim().length > 0;
    const explicitAlways = data.alwaysApply === true;
    globs = typeof data.globs === 'string' ? data.globs : undefined;
    if (hasGlobs && !explicitAlways) {
      conditional = true;
      alwaysApply = false;
      lazyTokens = startupTokens;
      startupTokens = 0;
    }
  }

  const scopedSubdir = Boolean(options.scopedSubdir);
  if (scopedSubdir) {
    conditional = true;
    alwaysApply = false;
    lazyTokens = startupTokens;
    startupTokens = 0;
  }

  const directives = analyzeRuleDirectives(effective);

  items.push({
    id: `${scope}:rule:${agent}:${filePath}`,
    name,
    agent,
    category: 'rule',
    scope,
    path: filePath,
    enabled: true,
    startupTokens,
    lazyTokens,
    bytes: totalBytes,
    lines: totalLines,
    domainTags: ['general'],
    meta: {
      alwaysApply,
      conditional,
      scopedSubdir: scopedSubdir || undefined,
      globs,
      truncatedBytes: truncatedBytes || undefined,
      truncatedLines: truncatedLines || undefined,
      imports: imports.length ? imports : undefined,
      missingImports: missingImports.length ? missingImports : undefined,
      imperativeCount: directives.imperativeCount,
      fluffCount: directives.fluffCount,
      fluffTokens: directives.fluffTokens,
    },
  });
}

function scanSkillsFolder(
  skillsRoot: string,
  agent: AgentKind,
  scope: ScopeKind,
  items: ContextItem[],
): void {
  for (const entry of readDirEntries(skillsRoot)) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(skillsRoot, entry.name, 'SKILL.md');
    const measured = measureSkillFile(skillMd);
    if (!measured) continue;

    items.push({
      id: `${scope}:skill:${agent}:${skillMd}`,
      name: measured.name,
      agent,
      category: 'skill',
      scope,
      path: skillMd,
      enabled: true,
      startupTokens: measured.startupTokens,
      lazyTokens: measured.lazyTokens,
      bytes: measured.bytes,
      lines: measured.lines,
      domainTags: inferDomainTags(measured.name, measured.description),
      meta: {
        description: measured.description,
      },
    });
  }
}

function scanGlobalAgents(
  homeDir: string,
  items: ContextItem[],
  pendingProbes: PendingMcpProbe[],
): void {
  const geminiConfigDir = path.join(homeDir, '.gemini', 'config');
  if (fs.existsSync(geminiConfigDir)) {
    const configPath = path.join(geminiConfigDir, 'config.json');
    const configRaw = safeReadText(configPath);
    const configJson = configRaw
      ? parseJsonc<{ plugins?: Record<string, { enabled?: boolean }> }>(configRaw)
      : null;
    const pluginPrefs = configJson?.plugins ?? {};

    const pluginsDir = path.join(geminiConfigDir, 'plugins');
    for (const entry of readDirEntries(pluginsDir)) {
      if (!entry.isDirectory()) continue;
      const pluginPath = path.join(pluginsDir, entry.name);
      const manifest = loadPluginManifest(pluginPath);
      const hasComponents =
        manifest !== null ||
        fs.existsSync(path.join(pluginPath, 'skills')) ||
        fs.existsSync(path.join(pluginPath, 'rules')) ||
        fs.existsSync(path.join(pluginPath, 'mcp_config.json'));

      if (!hasComponents) continue;

      const pref = pluginPrefs[entry.name];
      const enabled =
        typeof pref?.enabled === 'boolean'
          ? pref.enabled
          : !(manifest?.disabled === true);

      items.push(
        measurePluginDirectory(
          pluginPath,
          entry.name,
          'global',
          enabled,
          'global',
          pendingProbes,
        ),
      );
    }

    scanMcpConfigFile(
      path.join(geminiConfigDir, 'mcp_config.json'),
      'antigravity',
      'global',
      'Global Antigravity MCP',
      items,
      pendingProbes,
    );
    scanSkillsFolder(
      path.join(geminiConfigDir, 'skills'),
      'antigravity',
      'global',
      items,
    );
    for (const entry of readDirEntries(path.join(geminiConfigDir, 'rules'))) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        scanRuleFile(
          path.join(geminiConfigDir, 'rules', entry.name),
          `~/.gemini/config/rules/${entry.name}`,
          'antigravity',
          'global',
          items,
          [geminiConfigDir],
          { capBytes: ANTIGRAVITY_RULE_BYTE_CAP },
        );
      }
    }
  }

  const claudeDir = path.join(homeDir, '.claude');
  if (fs.existsSync(claudeDir)) {
    const globalClaudeMd = path.join(claudeDir, 'CLAUDE.md');
    if (fs.existsSync(globalClaudeMd)) {
      scanRuleFile(globalClaudeMd, '~/.claude/CLAUDE.md', 'claude', 'global', items, [
        claudeDir,
      ]);
    }
    scanSkillsFolder(path.join(claudeDir, 'skills'), 'claude', 'global', items);
  }

  const cursorRulesDir = path.join(homeDir, '.cursor', 'rules');
  for (const entry of readDirEntries(cursorRulesDir)) {
    if (entry.isFile() && (entry.name.endsWith('.mdc') || entry.name.endsWith('.md'))) {
      scanRuleFile(
        path.join(cursorRulesDir, entry.name),
        `~/.cursor/rules/${entry.name}`,
        'cursor',
        'global',
        items,
        [cursorRulesDir],
      );
    }
  }
}

function scanWorkspaceTree(
  workspaceRoot: string,
  currentDir: string,
  depth: number,
  items: ContextItem[],
  pendingProbes: PendingMcpProbe[],
): void {
  const entries = readDirEntries(currentDir);
  const relDir = path.relative(workspaceRoot, currentDir).replace(/\\/g, '/');
  const isSubdir = depth > 0;

  for (const entry of entries) {
    const full = path.join(currentDir, entry.name);
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;

    if (entry.isFile()) {
      const upper = entry.name.toUpperCase();
      if (upper === 'AGENTS.MD') {
        scanRuleFile(full, rel, 'shared', 'workspace', items, [workspaceRoot], {
          capBytes: ANTIGRAVITY_RULE_BYTE_CAP,
          scopedSubdir: isSubdir,
        });
      } else if (upper === 'GEMINI.MD') {
        scanRuleFile(full, rel, 'antigravity', 'workspace', items, [workspaceRoot], {
          capBytes: ANTIGRAVITY_RULE_BYTE_CAP,
          scopedSubdir: isSubdir,
        });
      } else if (upper === 'CLAUDE.MD') {
        scanRuleFile(full, rel, 'claude', 'workspace', items, [workspaceRoot], {
          scopedSubdir: isSubdir,
        });
      } else if (depth === 0 && entry.name === '.cursorrules') {
        scanRuleFile(full, rel, 'cursor', 'workspace', items, [workspaceRoot]);
      } else if (depth === 0 && entry.name === '.mcp.json') {
        scanMcpConfigFile(full, 'mcp', 'workspace', 'Workspace MCP', items, pendingProbes);
      }
      continue;
    }

    if (!entry.isDirectory()) continue;

    if (depth === 0 && (entry.name === '.agents' || entry.name === '.agent')) {
      const rulesDir = path.join(full, 'rules');
      for (const r of readDirEntries(rulesDir)) {
        if (r.isFile() && r.name.toLowerCase().endsWith('.md')) {
          scanRuleFile(
            path.join(rulesDir, r.name),
            `${entry.name}/rules/${r.name}`,
            'antigravity',
            'workspace',
            items,
            [workspaceRoot],
            { capBytes: ANTIGRAVITY_RULE_BYTE_CAP },
          );
        }
      }
      scanSkillsFolder(path.join(full, 'skills'), 'antigravity', 'workspace', items);
      for (const p of readDirEntries(path.join(full, 'plugins'))) {
        if (!p.isDirectory()) continue;
        const pPath = path.join(full, 'plugins', p.name);
        const manifest = loadPluginManifest(pPath);
        const enabled = !(manifest?.disabled === true);
        items.push(
          measurePluginDirectory(
            pPath,
            p.name,
            'workspace',
            enabled,
            'workspace',
            pendingProbes,
          ),
        );
      }
      scanMcpConfigFile(
        path.join(full, 'mcp_config.json'),
        'antigravity',
        'workspace',
        'Workspace .agents MCP',
        items,
        pendingProbes,
      );
      continue;
    }

    if (depth === 0 && entry.name === '.claude') {
      scanSkillsFolder(path.join(full, 'skills'), 'claude', 'workspace', items);
      const cmdsDir = path.join(full, 'commands');
      for (const c of readDirEntries(cmdsDir)) {
        if (c.isFile() && c.name.toLowerCase().endsWith('.md')) {
          const cmdPath = path.join(cmdsDir, c.name);
          const raw = safeReadText(cmdPath);
          if (raw) {
            items.push({
              id: `workspace:skill:claude:${cmdPath}`,
              name: `/${c.name.replace(/\.md$/i, '')}`,
              agent: 'claude',
              category: 'skill',
              scope: 'workspace',
              path: cmdPath,
              enabled: true,
              startupTokens: 12,
              lazyTokens: estimateTokens(raw),
              bytes: Buffer.byteLength(raw, 'utf8'),
              lines: countLines(raw),
              domainTags: ['general'],
            });
          }
        }
      }
      continue;
    }

    if (depth === 0 && entry.name === '.cursor') {
      const cRules = path.join(full, 'rules');
      for (const r of readDirEntries(cRules)) {
        if (r.isFile() && (r.name.endsWith('.mdc') || r.name.endsWith('.md'))) {
          scanRuleFile(
            path.join(cRules, r.name),
            `.cursor/rules/${r.name}`,
            'cursor',
            'workspace',
            items,
            [workspaceRoot],
          );
        }
      }
      continue;
    }

    if (depth === 0 && entry.name === '.github') {
      const copilot = path.join(full, 'copilot-instructions.md');
      if (fs.existsSync(copilot)) {
        scanRuleFile(copilot, '.github/copilot-instructions.md', 'copilot', 'workspace', items, [
          workspaceRoot,
        ]);
      }
      scanSkillsFolder(path.join(full, 'skills'), 'copilot', 'workspace', items);
      continue;
    }

    if (depth < 3 && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
      scanWorkspaceTree(workspaceRoot, full, depth + 1, items, pendingProbes);
    }
  }
}

function lensApplies(agentLens: AgentKind | 'all', item: ContextItem): boolean {
  if (agentLens === 'all') return true;
  if (agentLens === 'antigravity') {
    return item.agent === 'antigravity' || item.agent === 'shared' || item.agent === 'mcp';
  }
  if (agentLens === 'claude') {
    return item.agent === 'claude' || item.agent === 'shared' || item.agent === 'mcp';
  }
  if (agentLens === 'cursor') {
    return item.agent === 'cursor' || item.agent === 'shared' || item.agent === 'mcp';
  }
  if (agentLens === 'copilot') {
    return item.agent === 'copilot' || item.agent === 'shared';
  }
  return item.agent === agentLens;
}

/**
 * Claude Code's ENABLE_TOOL_SEARCH, from the shell env or settings files (local > project > user).
 * shortcut: ignores model/provider fallbacks (pre-Opus-4 models, Azure Foundry load everything upfront).
 */
function resolveClaudeToolSearch(homeDir: string, workspaceRoot: string): string | undefined {
  if (process.env.ENABLE_TOOL_SEARCH !== undefined) return process.env.ENABLE_TOOL_SEARCH;
  const files = [
    path.join(workspaceRoot, '.claude', 'settings.local.json'),
    path.join(workspaceRoot, '.claude', 'settings.json'),
    path.join(homeDir, '.claude', 'settings.json'),
  ];
  for (const f of files) {
    const raw = safeReadText(f);
    const val = raw ? parseJsonc<{ env?: Record<string, unknown> }>(raw)?.env?.ENABLE_TOOL_SEARCH : undefined;
    if (val !== undefined) return String(val);
  }
  return undefined;
}

/** Whether Claude Code defers MCP schemas, given ENABLE_TOOL_SEARCH and the upfront MCP total. */
export function claudeDefersMcp(toolSearch: string | undefined, upfrontMcpTokens: number): boolean {
  const v = (toolSearch ?? '').trim().toLowerCase();
  if (v === 'false') return false;
  const auto = /^auto(?::(\d+(?:\.\d+)?))?$/.exec(v);
  if (auto) {
    const pct = auto[1] !== undefined ? Number(auto[1]) : 10;
    return upfrontMcpTokens >= (pct / 100) * 200_000;
  }
  return true; // unset, 'true' or unknown values: deferred by default
}

function buildLensesAndAttention(items: ContextItem[], claudeToolSearch?: string): {
  agentLenses: Record<string, AgentLensSummary>;
  attention: AttentionMetrics;
} {
  const lenses: Array<AgentKind | 'all'> = ['all', 'antigravity', 'claude', 'cursor', 'copilot'];
  const agentLenses: Record<string, AgentLensSummary> = {};
  const isDeferrable = (item: ContextItem) =>
    item.category === 'mcp' && item.meta?.deferredTokens !== undefined && item.meta.alwaysLoad !== true;
  const claudeUpfrontMcp = items
    .filter((i) => i.enabled && lensApplies('claude', i) && isDeferrable(i))
    .reduce((acc, i) => acc + i.startupTokens, 0);
  const claudeDefers = claudeDefersMcp(claudeToolSearch, claudeUpfrontMcp);

  for (const lens of lenses) {
    let startupTokens = 0;
    let lazyTokens = 0;
    let activeCount = 0;
    let directiveCount = 0;
    let deferredMcpSavings = 0;

    for (const item of items) {
      if (!item.enabled || !lensApplies(lens, item)) continue;
      activeCount++;
      if (lens === 'claude' && claudeDefers && isDeferrable(item)) {
        const deferred = Math.min(item.startupTokens, item.meta!.deferredTokens!);
        startupTokens += deferred;
        deferredMcpSavings += item.startupTokens - deferred;
      } else {
        startupTokens += item.startupTokens;
      }
      lazyTokens += item.lazyTokens;
      if (item.startupTokens > 0) {
        directiveCount += item.meta?.imperativeCount ?? 0;
      }
    }

    agentLenses[lens] = {
      agent: lens,
      startupTokens,
      lazyTokens,
      activeCount,
      windowPct200k: Number(((startupTokens / 200_000) * 100).toFixed(2)),
      directiveCount,
      deferredMcpSavings: lens === 'claude' ? deferredMcpSavings : undefined,
    };
  }

  const allLens = agentLenses.all;
  const fluffTokens = items
    .filter((i) => i.enabled && i.startupTokens > 0)
    .reduce((acc, i) => acc + (i.meta?.fluffTokens ?? 0), 0);
  const estTurnsBeforeCompact = Math.max(
    1,
    Math.floor(
      Math.max(0, 160_000 - allLens.startupTokens) /
        Math.max(1000, 3500 + allLens.startupTokens * 0.15),
    ),
  );

  return {
    agentLenses,
    attention: {
      totalDirectives: allLens.directiveCount,
      fluffTokens,
      windowPct200k: allLens.windowPct200k,
      estTurnsBeforeCompact,
    },
  };
}

function computeSummary(
  items: ContextItem[],
  healthScore: number,
  grade: string,
): ScanSummary {
  let activeStartupTokens = 0;
  let disabledSavedTokens = 0;
  let lazyOnDemandTokens = 0;
  let activeCount = 0;
  let disabledCount = 0;
  const byAgent: Record<string, number> = {};
  const byCategory: Record<string, number> = {};

  for (const item of items) {
    if (item.enabled) {
      activeCount++;
      activeStartupTokens += item.startupTokens;
      lazyOnDemandTokens += item.lazyTokens;
      byAgent[item.agent] = (byAgent[item.agent] ?? 0) + item.startupTokens;
      byCategory[item.category] = (byCategory[item.category] ?? 0) + item.startupTokens;
    } else {
      disabledCount++;
      disabledSavedTokens += item.startupTokens;
    }
  }

  return {
    activeStartupTokens,
    disabledSavedTokens,
    lazyOnDemandTokens,
    activeCount,
    disabledCount,
    byAgent,
    byCategory,
    healthScore,
    grade,
  };
}

function sortItems(items: ContextItem[]): void {
  items.sort((a, b) => {
    const aCost = a.enabled ? a.startupTokens : 0;
    const bCost = b.enabled ? b.startupTokens : 0;
    if (bCost !== aCost) return bCost - aCost;
    if (b.startupTokens !== a.startupTokens) return b.startupTokens - a.startupTokens;
    return a.name.localeCompare(b.name);
  });
}

function collectParseIssuesForItems(
  items: ContextItem[],
  workspaceRoot: string,
): ParseIssue[] {
  const issues: ParseIssue[] = [];
  const seen = new Set<string>();

  const checkJsonc = (filePath: string, label: string) => {
    if (seen.has(filePath)) return;
    const raw = safeReadText(filePath);
    if (!raw || !raw.trim()) return;
    seen.add(filePath);
    if (parseJsonc(raw) === null) {
      issues.push({
        filePath,
        name: label,
        format: 'jsonc',
        reason: 'invalid JSON/JSONC syntax',
      });
    }
  };

  for (const item of items) {
    if (item.category === 'mcp') {
      checkJsonc(item.path, path.basename(item.path));
    } else if (
      (item.category === 'skill' && path.basename(item.path).toUpperCase() === 'SKILL.MD') ||
      (item.category === 'rule' && item.path.toLowerCase().endsWith('.mdc'))
    ) {
      if (seen.has(item.path)) continue;
      seen.add(item.path);
      const raw = safeReadText(item.path);
      if (raw && hasUnclosedFrontmatter(raw)) {
        issues.push({
          filePath: item.path,
          name: item.name,
          format: 'yaml',
          reason: 'unclosed --- frontmatter',
        });
      }
    }
  }

  // Also check workspace .mcp.json & .agents/mcp_config.json even if parseJsonc failed before creating items
  const wsMcp = path.join(workspaceRoot, '.mcp.json');
  if (fs.existsSync(wsMcp)) checkJsonc(wsMcp, '.mcp.json');
  const agentsMcp = path.join(workspaceRoot, '.agents', 'mcp_config.json');
  if (fs.existsSync(agentsMcp)) checkJsonc(agentsMcp, '.agents/mcp_config.json');

  return issues;
}

function finalizeReport(
  workspaceRoot: string,
  homeDir: string,
  includeGlobal: boolean,
  items: ContextItem[],
  telemetry: TelemetrySummary,
): ScanReport {
  sortItems(items);
  const stack = detectWorkspaceStack(workspaceRoot);
  const { agentLenses, attention } = buildLensesAndAttention(
    items,
    resolveClaudeToolSearch(homeDir, workspaceRoot),
  );
  const parseIssues = collectParseIssuesForItems(items, workspaceRoot);
  const { diagnostics, healthScore, grade } = auditScan(
    workspaceRoot,
    stack,
    items,
    attention,
    telemetry,
    parseIssues,
  );
  const splitCandidates = findSplitCandidates(workspaceRoot, items);
  const splitBackups = listSplitBackups(workspaceRoot);
  const summary = computeSummary(items, healthScore, grade);
  const profile = loadWorkspaceProfile(workspaceRoot);

  return {
    scannedAt: new Date().toISOString(),
    workspaceRoot,
    includeGlobal,
    stack,
    items,
    summary,
    diagnostics,
    splitCandidates,
    splitBackups,
    agentLenses,
    attention,
    telemetry,
    profile,
  };
}

function collectEnvironmentBase(options: ScanOptions): {
  workspaceRoot: string;
  includeGlobal: boolean;
  homeDir: string;
  items: ContextItem[];
  pendingProbes: PendingMcpProbe[];
  telemetry: TelemetrySummary;
} {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const includeGlobal = options.includeGlobal ?? true;
  const homeDir = options.homeDir ?? os.homedir();

  const items: ContextItem[] = [];
  const pendingProbes: PendingMcpProbe[] = [];

  if (includeGlobal) {
    scanGlobalAgents(homeDir, items, pendingProbes);
  }
  if (fs.existsSync(workspaceRoot)) {
    scanWorkspaceTree(workspaceRoot, workspaceRoot, 0, items, pendingProbes);
  }

  const telemetry = includeGlobal
    ? scanLocalSessionTelemetry(homeDir, items)
    : { sessionsScanned: 0, itemHits: {} };

  return { workspaceRoot, includeGlobal, homeDir, items, pendingProbes, telemetry };
}

export function scanEnvironment(options: ScanOptions): ScanReport {
  const base = collectEnvironmentBase(options);
  return finalizeReport(base.workspaceRoot, base.homeDir, base.includeGlobal, base.items, base.telemetry);
}

export async function scanEnvironmentAsync(options: AsyncScanOptions): Promise<ScanReport> {
  const base = collectEnvironmentBase(options);
  const probeMcp = options.probeMcp ?? true;

  if (probeMcp && base.pendingProbes.length > 0) {
    const probeResults = await Promise.all(
      base.pendingProbes.map(async (p) => ({
        probe: p,
        res:
          p.scope !== 'global' && options.trustWorkspaceMcp !== true
            ? { probed: false, startupTokens: MCP_SERVER_ESTIMATED_TOKENS, tools: [], probeError: UNTRUSTED_WORKSPACE_MCP }
            : await probeMcpServer(p.serverName, p.config, base.workspaceRoot),
      })),
    );

    // Group results by itemId so plugins with multiple MCP servers aggregate cleanly
    const byItem = new Map<
      string,
      {
        isPlugin: boolean;
        probedCount: number;
        totalProbedTokens: number;
        estimatedCount: number;
        tools: McpToolInfo[];
        errors: string[];
      }
    >();

    for (const { probe, res } of probeResults) {
      const entry = byItem.get(probe.itemId) ?? {
        isPlugin: probe.isPlugin,
        probedCount: 0,
        totalProbedTokens: 0,
        estimatedCount: 0,
        tools: [],
        errors: [],
      };
      if (res.probed) {
        entry.probedCount++;
        entry.totalProbedTokens += res.startupTokens;
        entry.tools.push(...res.tools);
      } else {
        entry.estimatedCount++;
        if (res.probeError) entry.errors.push(`${probe.serverName}: ${res.probeError}`);
      }
      byItem.set(probe.itemId, entry);
    }

    for (const item of base.items) {
      const agg = byItem.get(item.id);
      if (!agg) continue;

      if (agg.probedCount > 0) {
        if (agg.isPlugin) {
          const prevMcpEstimate = (item.meta?.mcpCount ?? 0) * MCP_SERVER_ESTIMATED_TOKENS;
          const newMcpTokens =
            agg.totalProbedTokens + agg.estimatedCount * MCP_SERVER_ESTIMATED_TOKENS;
          item.startupTokens = Math.max(0, item.startupTokens - prevMcpEstimate + newMcpTokens);
        } else {
          item.startupTokens = agg.totalProbedTokens;
        }
        agg.tools.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
        item.meta = {
          ...(item.meta ?? {}),
          probed: true,
          estimated: agg.estimatedCount > 0,
          mcpTools: agg.tools,
          probeError: agg.errors.length ? agg.errors.join('; ') : undefined,
        };
        if (!agg.isPlugin) {
          // Deferred: only names load, except tools marked alwaysLoad (unless the config forces alwaysLoad: false).
          const serverForcesDefer = item.meta.alwaysLoad === false;
          item.meta.deferredTokens =
            agg.tools.reduce(
              (acc, t) => acc + (t.alwaysLoad && !serverForcesDefer ? t.tokens : estimateTokens(t.name) + 3),
              0,
            ) + agg.estimatedCount * MCP_SERVER_DEFERRED_ESTIMATE;
        }
      } else if (agg.errors.length > 0) {
        item.meta = {
          ...(item.meta ?? {}),
          probed: false,
          probeError: agg.errors.join('; '),
        };
      }
    }

    // Re-run telemetry matching with probed tool names if global telemetry was scanned
    if (base.includeGlobal && base.telemetry.sessionsScanned > 0) {
      base.telemetry = scanLocalSessionTelemetry(base.homeDir, base.items);
    }
  }

  return finalizeReport(base.workspaceRoot, base.homeDir, base.includeGlobal, base.items, base.telemetry);
}
