import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentKind,
  AgentLensSummary,
  AttentionMetrics,
  ContextItem,
  McpToolInfo,
  MeasuredUsage,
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
import { parseCodexMcpServers } from './codexToml.js';
import { buildLensContext, LENSES, lensApplies } from './lenses.js';
import { estimateTokens } from './tokenizer.js';
import { claudeProjectDirName, normalizeMcpServerName, scanMeasuredUsage } from './usage.js';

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
const CODEX_DOC_MAX_BYTES = 32 * 1024;
const MCP_SERVER_ESTIMATED_TOKENS = 800;
export const DEFAULT_WINDOW_TOKENS = 200_000;
// shortcut: unprobed servers have unknown tool names; assume ~10 names at ~8 tokens. Probe for real numbers.
const MCP_SERVER_DEFERRED_ESTIMATE = 80;

export interface ScanOptions {
  workspaceRoot: string;
  includeGlobal?: boolean;
  homeDir?: string;
  /** Context window used for % and compaction math (default 200k, or .cntxray.json contextWindow). */
  windowTokens?: number;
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

/** Files under dir (recursive, bounded) whose name matches re; returns paths relative to dir with '/'. */
function listFilesRecursive(dir: string, re: RegExp, maxDepth = 4, prefix = ''): string[] {
  if (maxDepth < 0) return [];
  const out: string[] = [];
  for (const e of readDirEntries(dir)) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFilesRecursive(path.join(dir, e.name), re, maxDepth - 1, rel));
    else if (e.isFile() && re.test(e.name)) out.push(rel);
  }
  return out.sort();
}

function readDirEntries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Claude Code strips block-level HTML comments from memory files before injecting them. */
function stripHtmlComments(md: string): string {
  return md.replace(/<!--[\s\S]*?-->/g, '');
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
  // Claude Code follows @imports up to 4 hops deep.
  if (depth >= 4) {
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
  addMcpServers(parsed?.mcpServers, mcpPath, raw, agent, scope, label, items, pendingProbes);
}

/** Adds one item (and a pending probe) per server in an `mcpServers`-style map. */
function addMcpServers(
  servers: Record<string, McpServerConfig> | undefined,
  mcpPath: string,
  raw: string,
  agent: AgentKind,
  scope: ScopeKind,
  label: string,
  items: ContextItem[],
  pendingProbes: PendingMcpProbe[],
  idTag?: string,
): void {
  const serverEntries = servers && typeof servers === 'object' ? Object.entries(servers) : [];
  if (serverEntries.length === 0) return;

  for (const [serverName, cfg] of serverEntries) {
    const enabled = cfg?.disabled !== true && (cfg as { enabled?: boolean })?.enabled !== false;
    const id = `${scope}:mcp:${agent}:${idTag ? `${idTag}:` : ''}${serverName}`;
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
        serverName,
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

const ANTIGRAVITY_TRIGGERS = new Set(['always_on', 'model_decision', 'glob', 'manual']);

/** Antigravity silently discards .agents/rules files without frontmatter or with an unknown trigger. */
function antigravityRuleIgnoredReason(file: string): string | undefined {
  const raw = safeReadText(file);
  if (raw === null) return undefined;
  if (!raw.startsWith('---')) {
    return 'Antigravity discards .agents/rules files without frontmatter; add "trigger: always_on" (or model_decision, glob, manual)';
  }
  const trigger = parseFrontmatter(raw).data.trigger;
  if (typeof trigger !== 'string' || !ANTIGRAVITY_TRIGGERS.has(trigger)) {
    const what = typeof trigger === 'string' ? `unknown trigger "${trigger}"` : 'no trigger';
    return `Antigravity discards rules with ${what}; use always_on, model_decision, glob or manual`;
  }
  return undefined;
}

function scanRuleFile(
  filePath: string,
  name: string,
  agent: AgentKind,
  scope: ScopeKind,
  items: ContextItem[],
  allowedImportRoots: string[],
  options: {
    capBytes?: number;
    /** The cap applies only to this lens; other lenses count the full file. */
    capLens?: string;
    scopedSubdir?: boolean;
    /** The agent silently skips this file (e.g. no frontmatter); counts as 0 and is reported. */
    ignoredReason?: string;
  } = {},
): void {
  const raw = safeReadText(filePath);
  if (raw === null) return;

  const totalBytes = Buffer.byteLength(raw, 'utf8');
  const totalLines = countLines(raw);
  const lensOverrides: Record<string, number> = {};
  const truncateTo = (bytes: number) => Buffer.from(raw, 'utf8').subarray(0, bytes).toString('utf8');
  if (options.capLens && options.capBytes && totalBytes > options.capBytes) {
    lensOverrides[options.capLens] = estimateTokens(truncateTo(options.capBytes));
  }
  // Codex reads at most project_doc_max_bytes (32 KiB) of AGENTS.md.
  if (path.basename(filePath).toUpperCase() === 'AGENTS.MD' && totalBytes > CODEX_DOC_MAX_BYTES) {
    lensOverrides.codex = estimateTokens(truncateTo(CODEX_DOC_MAX_BYTES));
  }
  const capBytes = options.capLens ? undefined : options.capBytes;
  const isTruncated = Boolean(capBytes && totalBytes > capBytes);
  const effective = isTruncated && capBytes
    ? Buffer.from(raw, 'utf8').subarray(0, capBytes).toString('utf8')
    : raw;

  // Truncation is reported for whichever cap applies (own-agent cap or a lens-only cap).
  const reportCap = capBytes ?? (options.capLens ? options.capBytes : undefined);
  const truncatedBytes = reportCap && totalBytes > reportCap ? totalBytes - reportCap : 0;
  const truncatedLines = truncatedBytes ? Math.max(1, totalLines - countLines(truncateTo(reportCap!))) : 0;

  const upperName = path.basename(filePath).toUpperCase();
  const isClaudeMemory = agent === 'claude' && /\.MD$/.test(upperName);
  let startupTokens = estimateTokens(isClaudeMemory ? stripHtmlComments(effective) : effective);
  let lazyTokens = 0;
  let conditional = false;
  let alwaysApply = true;
  let globs: string | undefined;

  let imports: string[] = [];
  let missingImports: string[] = [];

  if (upperName === 'CLAUDE.MD' || upperName === 'CLAUDE.LOCAL.MD') {
    const resolved = resolveAtImports(
      filePath,
      effective,
      allowedImportRoots,
      new Set([path.resolve(filePath)]),
    );
    startupTokens += resolved.importedTokens;
    imports = resolved.imports;
    missingImports = resolved.missingImports;
  } else if (upperName === 'GEMINI.MD') {
    // Gemini CLI inlines @file imports; Antigravity does not (its includes are @[label](path)).
    const resolved = resolveAtImports(filePath, effective, allowedImportRoots, new Set([path.resolve(filePath)]));
    if (resolved.importedTokens > 0) lensOverrides.gemini = startupTokens + resolved.importedTokens;
    imports = resolved.imports;
    missingImports = resolved.missingImports;
  }

  if (filePath.toLowerCase().endsWith('.mdc')) {
    const { data } = parseFrontmatter(raw);
    const hasGlobs = typeof data.globs === 'string' && data.globs.trim().length > 0;
    const explicitAlways = data.alwaysApply === true;
    globs = typeof data.globs === 'string' ? data.globs : undefined;
    const description = typeof data.description === 'string' ? data.description.trim() : '';
    if (!explicitAlways) {
      // Cursor: globs = auto-attached, description only = agent-requested (description loads), neither = manual @-mention.
      conditional = true;
      alwaysApply = false;
      lazyTokens = startupTokens;
      startupTokens = !hasGlobs && description ? estimateTokens(description) + 10 : 0;
    }
  }

  // Windsurf-style frontmatter: only trigger: always_on loads in full; model_decision loads its description.
  if (!filePath.toLowerCase().endsWith('.mdc') && (raw.startsWith('---') || /\.instructions\.md$/i.test(filePath))) {
    const { data } = parseFrontmatter(raw);
    const trigger = typeof data.trigger === 'string' ? data.trigger : undefined;
    const paths = data.paths ?? data.applyTo;
    const pathScoped =
      (typeof paths === 'string' && paths.trim() !== '' && !/^\*\*(\/\*)?$/.test(paths.trim())) ||
      (Array.isArray(paths) && paths.length > 0);
    if (trigger && trigger !== 'always_on') {
      conditional = true;
      alwaysApply = false;
      lazyTokens = startupTokens;
      startupTokens =
        trigger === 'model_decision' && typeof data.description === 'string'
          ? estimateTokens(data.description) + 10
          : 0;
      globs = typeof data.globs === 'string' ? data.globs : undefined;
    } else if (/\.instructions\.md$/i.test(filePath) && paths === undefined) {
      // Copilot path-specific instructions without applyTo are never auto-attached.
      conditional = true;
      alwaysApply = false;
      lazyTokens = startupTokens;
      startupTokens = 0;
    } else if (pathScoped) {
      // Claude/Cline `paths:` and Copilot `applyTo:` rules load only when matching files are touched.
      conditional = true;
      alwaysApply = false;
      lazyTokens = startupTokens;
      startupTokens = 0;
      globs = Array.isArray(paths) ? paths.join(', ') : String(paths);
    }
  }

  const scopedSubdir = Boolean(options.scopedSubdir);
  if (scopedSubdir) {
    conditional = true;
    alwaysApply = false;
    lazyTokens = startupTokens;
    startupTokens = 0;
  }

  if (options.ignoredReason) {
    lazyTokens = 0;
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
      truncatedLens: truncatedBytes && options.capLens ? options.capLens : undefined,
      truncatedCapBytes: truncatedBytes ? reportCap : undefined,
      truncatedLines: truncatedLines || undefined,
      imports: imports.length ? imports : undefined,
      missingImports: missingImports.length ? missingImports : undefined,
      imperativeCount: directives.imperativeCount,
      fluffCount: directives.fluffCount,
      fluffTokens: directives.fluffTokens,
      lensTokenOverrides: startupTokens > 0 && Object.keys(lensOverrides).length ? lensOverrides : undefined,
      ignoredReason: options.ignoredReason,
    },
  });
  if (options.ignoredReason) items[items.length - 1].enabled = false;
}

/**
 * Claude Code slash commands and subagents: their names and descriptions are listed to the
 * model at startup (skill and subagent listings); the body loads only when used.
 */
function scanClaudeMdEntries(dir: string, kind: 'command' | 'agent', scope: ScopeKind, items: ContextItem[]): void {
  for (const e of readDirEntries(dir)) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue;
    const file = path.join(dir, e.name);
    const m = measureSkillFile(file);
    if (!m) continue;
    const base = e.name.replace(/\.md$/i, '');
    items.push({
      id: `${scope}:skill:claude:${file}`,
      name: kind === 'command' ? `/${base}` : `agent: ${m.name === path.basename(dir) ? base : m.name}`,
      agent: 'claude',
      category: 'skill',
      scope,
      path: file,
      enabled: true,
      startupTokens: m.description ? m.startupTokens : 12,
      lazyTokens: m.lazyTokens,
      bytes: m.bytes,
      lines: m.lines,
      domainTags: inferDomainTags(base, m.description),
      meta: { description: m.description || undefined },
    });
  }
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

const CONTEXT_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit'];
// Windsurf: global rules file capped at 6,000 chars, each workspace rule file at 12,000.
const WINDSURF_RULE_CAP = 6_000;
const WINDSURF_WORKSPACE_RULE_CAP = 12_000;

/** Hook events in a plugin that can inject text into the agent's context. */
function findContextHooks(pluginPath: string, manifestHooks: unknown): string[] {
  const files = [path.join(pluginPath, 'hooks', 'hooks.json')];
  const refs = typeof manifestHooks === 'string' ? [manifestHooks] : Array.isArray(manifestHooks) ? manifestHooks : [];
  for (const ref of refs) if (typeof ref === 'string') files.push(path.resolve(pluginPath, ref));
  const events = new Set<string>();
  const collect = (hooks: unknown) => {
    if (!hooks || typeof hooks !== 'object') return;
    for (const ev of CONTEXT_HOOK_EVENTS) if (ev in (hooks as object)) events.add(ev);
  };
  if (manifestHooks && typeof manifestHooks === 'object' && !Array.isArray(manifestHooks)) collect(manifestHooks);
  for (const f of new Set(files)) {
    const raw = safeReadText(f);
    if (raw) collect(parseJsonc<{ hooks?: unknown }>(raw)?.hooks);
  }
  return [...events];
}

/** Claude Code `enabledPlugins`, resolved local > project > user like Claude Code does. */
function claudeEnabledPlugins(homeDir: string, workspaceRoot: string, userOnly = false): Record<string, boolean> {
  const merged: Record<string, boolean> = {};
  const files = [
    path.join(homeDir, '.claude', 'settings.json'),
    path.join(workspaceRoot, '.claude', 'settings.json'),
    path.join(workspaceRoot, '.claude', 'settings.local.json'),
  ];
  for (const f of userOnly ? files.slice(0, 1) : files) {
    const raw = safeReadText(f);
    const ep = raw ? parseJsonc<{ enabledPlugins?: Record<string, unknown> }>(raw)?.enabledPlugins : undefined;
    for (const [k, v] of Object.entries(ep ?? {})) if (typeof v === 'boolean') merged[k] = v;
  }
  return merged;
}

/** Installed Claude Code plugins: skill/command/agent descriptions load at startup; MCP servers and context hooks too. */
function scanClaudePlugins(
  homeDir: string,
  workspaceRoot: string,
  items: ContextItem[],
  pendingProbes: PendingMcpProbe[],
): void {
  const raw = safeReadText(path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json'));
  const installed = raw
    ? parseJsonc<{ plugins?: Record<string, Array<{ installPath?: string }>> }>(raw)?.plugins
    : undefined;
  if (!installed) return;
  const enabledMap = claudeEnabledPlugins(homeDir, workspaceRoot);
  // A repo's .claude/settings.json may enable a plugin for counting, but only the user's own setting lets us start its MCP servers.
  const userEnabled = claudeEnabledPlugins(homeDir, workspaceRoot, true);

  for (const [key, installs] of Object.entries(installed)) {
    const installPath = Array.isArray(installs) ? installs[0]?.installPath : undefined;
    if (!installPath || !fs.existsSync(installPath)) continue;
    const enabled = enabledMap[key] === true;
    const manifestRaw = safeReadText(path.join(installPath, '.claude-plugin', 'plugin.json'));
    const manifest = manifestRaw
      ? parseJsonc<{ name?: string; description?: string; hooks?: unknown; mcpServers?: unknown }>(manifestRaw)
      : null;

    let startupTokens = 0;
    let lazyTokens = 0;
    let bytes = 0;
    let skillCount = 0;
    const names: string[] = [];
    const measureMd = (file: string) => {
      const m = measureSkillFile(file);
      if (!m) return;
      skillCount++;
      names.push(m.name);
      startupTokens += m.startupTokens;
      lazyTokens += m.lazyTokens;
      bytes += m.bytes;
    };
    for (const e of readDirEntries(path.join(installPath, 'skills'))) {
      if (e.isDirectory()) measureMd(path.join(installPath, 'skills', e.name, 'SKILL.md'));
    }
    for (const sub of ['commands', 'agents']) {
      for (const e of readDirEntries(path.join(installPath, sub))) {
        if (e.isFile() && e.name.toLowerCase().endsWith('.md')) measureMd(path.join(installPath, sub, e.name));
      }
    }

    const contextHooks = findContextHooks(installPath, manifest?.hooks);
    const itemId = `global:plugin:claude:${key}`;
    items.push({
      id: itemId,
      name: manifest?.name || key,
      agent: 'claude',
      category: 'plugin',
      scope: 'global',
      path: installPath,
      enabled,
      startupTokens,
      lazyTokens,
      bytes,
      lines: 0,
      domainTags: inferDomainTags(`${key} ${names.join(' ')}`, manifest?.description ?? ''),
      meta: {
        pluginDir: key,
        skillCount,
        description: manifest?.description,
        contextHooks: contextHooks.length ? contextHooks : undefined,
      },
    });

    if (!enabled || userEnabled[key] !== true) continue;
    const mcpJson = path.join(installPath, '.mcp.json');
    const mcpRaw = safeReadText(mcpJson);
    const servers =
      (mcpRaw ? parseJsonc<{ mcpServers?: Record<string, McpServerConfig> }>(mcpRaw)?.mcpServers : undefined) ??
      (manifest?.mcpServers && typeof manifest.mcpServers === 'object'
        ? (manifest.mcpServers as Record<string, McpServerConfig>)
        : undefined);
    addMcpServers(servers, mcpRaw ? mcpJson : installPath, mcpRaw ?? '', 'claude', 'global', `Plugin ${key} MCP`, items, pendingProbes, key);
  }
}

function samePath(a: string, b: string): boolean {
  const n = (p: string) => {
    const r = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return n(a) === n(b);
}

/**
 * Claude Code also loads CLAUDE.md / CLAUDE.local.md from every folder above the workspace,
 * and the first 200 lines of its auto-memory file for this project.
 */
function scanClaudeAncestorsAndMemory(homeDir: string, workspaceRoot: string, items: ContextItem[], includeMemory: boolean): void {
  let dir = path.dirname(path.resolve(workspaceRoot));
  while (true) {
    for (const name of ['CLAUDE.md', 'CLAUDE.local.md']) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) {
        const rel = path.relative(workspaceRoot, file).replace(/\\/g, '/');
        scanRuleFile(file, rel, 'claude', 'workspace', items, [dir]);
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (!includeMemory) return;
  const memory = path.join(homeDir, '.claude', 'projects', claudeProjectDirName(workspaceRoot), 'memory', 'MEMORY.md');
  const raw = safeReadText(memory);
  if (raw) {
    scanRuleFile(memory, 'Auto memory (MEMORY.md)', 'claude', 'global', items, [path.dirname(memory)]);
    const item = items[items.length - 1];
    if (item?.path === memory) item.startupTokens = estimateTokens(raw.split(/\r?\n/).slice(0, 200).join('\n'));
  }
}

/**
 * Gemini CLI's settings.json `context.fileName` replaces GEMINI.md as the context file name
 * (string or list, e.g. ["AGENTS.md", "GEMINI.md"]). Workspace settings win over user settings.
 */
function applyGeminiContextFileName(homeDir: string, workspaceRoot: string, includeGlobal: boolean, items: ContextItem[]): void {
  const files = [path.join(workspaceRoot, '.gemini', 'settings.json')];
  if (includeGlobal) files.push(path.join(homeDir, '.gemini', 'settings.json'));
  let names: string[] | undefined;
  for (const f of files) {
    const raw = safeReadText(f);
    const v = raw ? parseJsonc<{ context?: { fileName?: unknown } }>(raw)?.context?.fileName : undefined;
    if (typeof v === 'string') names = [v];
    else if (Array.isArray(v)) names = v.filter((x): x is string => typeof x === 'string');
    if (names) break;
  }
  if (!names?.length) return;
  const wanted = new Set(names.map((n) => n.toUpperCase()));
  for (const item of items) {
    if (item.category === 'rule') {
      item.meta = { ...item.meta, geminiContext: wanted.has(path.basename(item.path).toUpperCase()) };
    }
  }
}

/** Claude Code settings model like "opus[1m]" means a 1M-token window. */
function inferClaudeWindow(homeDir: string, workspaceRoot: string): number | undefined {
  for (const f of [
    path.join(workspaceRoot, '.claude', 'settings.local.json'),
    path.join(workspaceRoot, '.claude', 'settings.json'),
    path.join(homeDir, '.claude', 'settings.json'),
  ]) {
    const raw = safeReadText(f);
    const model = raw ? parseJsonc<{ model?: unknown }>(raw)?.model : undefined;
    if (typeof model === 'string') return /\[1m\]/i.test(model) ? 1_000_000 : undefined;
  }
  return undefined;
}

/** ~/.claude.json: user-scope MCP servers and this workspace's local-scope servers. */
function scanClaudeJson(homeDir: string, workspaceRoot: string, items: ContextItem[], pendingProbes: PendingMcpProbe[]): void {
  const file = path.join(homeDir, '.claude.json');
  const raw = safeReadText(file);
  const j = raw
    ? parseJsonc<{
        mcpServers?: Record<string, McpServerConfig>;
        projects?: Record<string, { mcpServers?: Record<string, McpServerConfig> }>;
      }>(raw)
    : null;
  if (!j) return;
  const size = (m: unknown) => JSON.stringify(m ?? {});
  addMcpServers(j.mcpServers, file, size(j.mcpServers), 'claude', 'global', 'Claude user MCP', items, pendingProbes, 'user');
  const project = Object.entries(j.projects ?? {}).find(([k]) => samePath(k, workspaceRoot))?.[1];
  addMcpServers(project?.mcpServers, file, size(project?.mcpServers), 'claude', 'global', 'Claude local MCP', items, pendingProbes, 'local');
}

/** Codex CLI (~/.codex or $CODEX_HOME): global AGENTS.md and config.toml MCP servers. */
function scanCodexGlobal(homeDir: string, items: ContextItem[], pendingProbes: PendingMcpProbe[]): void {
  const codexHome = process.env.CODEX_HOME || path.join(homeDir, '.codex');
  // AGENTS.override.md replaces AGENTS.md when present.
  const override = path.join(codexHome, 'AGENTS.override.md');
  const agentsMd = fs.existsSync(override) ? override : path.join(codexHome, 'AGENTS.md');
  if (fs.existsSync(agentsMd)) {
    scanRuleFile(agentsMd, `~/.codex/${path.basename(agentsMd)}`, 'codex', 'global', items, [codexHome]);
  }
  const tomlPath = path.join(codexHome, 'config.toml');
  const toml = safeReadText(tomlPath);
  if (toml) addMcpServers(parseCodexMcpServers(toml), tomlPath, toml, 'codex', 'global', 'Codex MCP', items, pendingProbes);
}

/** Gemini CLI (~/.gemini/settings.json MCP servers) and the GEMINI.md that Gemini CLI and Antigravity both read. */
function scanGeminiGlobal(homeDir: string, items: ContextItem[], pendingProbes: PendingMcpProbe[]): void {
  const geminiDir = path.join(homeDir, '.gemini');
  // Global rule files Antigravity reads (antigravity.google/docs/rules); GEMINI.md is also Gemini CLI's.
  for (const [rel, owner] of [
    ['GEMINI.md', 'antigravity'],
    ['AGENTS.md', 'antigravity'],
    ['config/GEMINI.md', 'antigravity'],
    ['config/AGENTS.md', 'antigravity'],
  ] as const) {
    const file = path.join(geminiDir, rel);
    if (fs.existsSync(file)) {
      scanRuleFile(file, `~/.gemini/${rel}`, owner, 'global', items, [geminiDir], {
        capBytes: ANTIGRAVITY_RULE_BYTE_CAP,
        capLens: 'antigravity',
      });
    }
  }
  const settingsPath = path.join(geminiDir, 'settings.json');
  const raw = safeReadText(settingsPath);
  if (raw) {
    const servers = parseJsonc<{ mcpServers?: Record<string, McpServerConfig> }>(raw)?.mcpServers;
    addMcpServers(servers, settingsPath, raw, 'gemini', 'global', 'Gemini CLI MCP', items, pendingProbes);
  }
}

/** Windsurf global rules + MCP config, and Cline global rules. */
function scanWindsurfClineGlobal(homeDir: string, items: ContextItem[], pendingProbes: PendingMcpProbe[]): void {
  const wsDir = path.join(homeDir, '.codeium', 'windsurf');
  const globalRules = path.join(wsDir, 'memories', 'global_rules.md');
  if (fs.existsSync(globalRules)) {
    scanRuleFile(globalRules, '~/.codeium/windsurf/memories/global_rules.md', 'windsurf', 'global', items, [wsDir], {
      capBytes: WINDSURF_RULE_CAP,
    });
  }
  scanMcpConfigFile(path.join(wsDir, 'mcp_config.json'), 'windsurf', 'global', 'Windsurf MCP', items, pendingProbes);

  const clineRules = path.join(homeDir, 'Documents', 'Cline', 'Rules');
  for (const e of readDirEntries(clineRules)) {
    if (e.isFile() && /\.(md|txt)$/i.test(e.name)) {
      scanRuleFile(path.join(clineRules, e.name), `~/Documents/Cline/Rules/${e.name}`, 'cline', 'global', items, [clineRules]);
    }
  }
}

function scanGlobalAgents(
  homeDir: string,
  items: ContextItem[],
  pendingProbes: PendingMcpProbe[],
  workspaceRoot: string,
): void {
  scanClaudePlugins(homeDir, workspaceRoot, items, pendingProbes);
  scanClaudeJson(homeDir, workspaceRoot, items, pendingProbes);
  scanCodexGlobal(homeDir, items, pendingProbes);
  scanGeminiGlobal(homeDir, items, pendingProbes);
  scanWindsurfClineGlobal(homeDir, items, pendingProbes);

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
    scanClaudeMdEntries(path.join(claudeDir, 'commands'), 'command', 'global', items);
    scanClaudeMdEntries(path.join(claudeDir, 'agents'), 'agent', 'global', items);
  }

  const cursorRulesDir = path.join(homeDir, '.cursor', 'rules');
  for (const entry of readDirEntries(cursorRulesDir)) {
    if (entry.isFile() && entry.name.endsWith('.mdc')) {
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
          capLens: 'antigravity',
          scopedSubdir: isSubdir,
        });
      } else if (upper === 'GEMINI.MD') {
        scanRuleFile(full, rel, 'antigravity', 'workspace', items, [workspaceRoot], {
          capBytes: ANTIGRAVITY_RULE_BYTE_CAP,
          capLens: 'antigravity',
          scopedSubdir: isSubdir,
        });
      } else if (upper === 'CLAUDE.MD') {
        scanRuleFile(full, rel, 'claude', 'workspace', items, [workspaceRoot], {
          scopedSubdir: isSubdir,
        });
      } else if (depth === 0 && entry.name === '.cursorrules') {
        scanRuleFile(full, rel, 'cursor', 'workspace', items, [workspaceRoot]);
      } else if (depth === 0 && entry.name === '.windsurfrules') {
        scanRuleFile(full, rel, 'windsurf', 'workspace', items, [workspaceRoot], { capBytes: WINDSURF_WORKSPACE_RULE_CAP });
      } else if (depth === 0 && entry.name === '.clinerules') {
        scanRuleFile(full, rel, 'cline', 'workspace', items, [workspaceRoot]);
      } else if (depth === 0 && upper === 'CLAUDE.LOCAL.MD') {
        scanRuleFile(full, rel, 'claude', 'workspace', items, [workspaceRoot]);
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
          const rulePath = path.join(rulesDir, r.name);
          scanRuleFile(rulePath, `${entry.name}/rules/${r.name}`, 'antigravity', 'workspace', items, [workspaceRoot], {
            capBytes: ANTIGRAVITY_RULE_BYTE_CAP,
            ignoredReason: antigravityRuleIgnoredReason(rulePath),
          });
        }
      }
      // Antigravity also reads .agents/AGENTS.md and .agents/GEMINI.md.
      for (const [file, owner] of [['AGENTS.md', 'shared'], ['GEMINI.md', 'antigravity']] as const) {
        const p = path.join(full, file);
        if (fs.existsSync(p)) {
          scanRuleFile(p, `${entry.name}/${file}`, owner, 'workspace', items, [workspaceRoot], {
            capBytes: ANTIGRAVITY_RULE_BYTE_CAP,
            capLens: 'antigravity',
          });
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

    if (depth === 0 && (entry.name === '.windsurf' || entry.name === '.clinerules' || entry.name === '.cline')) {
      const isWindsurf = entry.name === '.windsurf';
      const sub = entry.name === '.clinerules' ? '' : 'rules';
      const rulesDir = sub ? path.join(full, sub) : full;
      for (const r of readDirEntries(rulesDir)) {
        if (r.isFile() && /\.(md|txt)$/i.test(r.name)) {
          const relName = `${entry.name}/${sub ? `${sub}/` : ''}${r.name}`;
          scanRuleFile(path.join(rulesDir, r.name), relName, isWindsurf ? 'windsurf' : 'cline', 'workspace', items, [workspaceRoot], {
            capBytes: isWindsurf ? WINDSURF_WORKSPACE_RULE_CAP : undefined,
          });
        }
      }
      continue;
    }

    if (depth === 0 && entry.name === '.gemini') {
      scanMcpConfigFile(path.join(full, 'settings.json'), 'gemini', 'workspace', 'Workspace Gemini CLI MCP', items, pendingProbes);
      continue;
    }

    if (depth === 0 && entry.name === '.claude') {
      const innerMd = path.join(full, 'CLAUDE.md');
      if (fs.existsSync(innerMd)) scanRuleFile(innerMd, '.claude/CLAUDE.md', 'claude', 'workspace', items, [workspaceRoot]);
      const rulesDir = path.join(full, 'rules');
      for (const rel of listFilesRecursive(rulesDir, /\.md$/i)) {
        scanRuleFile(path.join(rulesDir, rel), `.claude/rules/${rel}`, 'claude', 'workspace', items, [workspaceRoot]);
      }
      scanSkillsFolder(path.join(full, 'skills'), 'claude', 'workspace', items);
      scanClaudeMdEntries(path.join(full, 'commands'), 'command', 'workspace', items);
      scanClaudeMdEntries(path.join(full, 'agents'), 'agent', 'workspace', items);
      continue;
    }

    // VS Code / Copilot agent mode MCP servers (note: the key is "servers", not "mcpServers").
    if (depth === 0 && entry.name === '.vscode') {
      const vsPath = path.join(full, 'mcp.json');
      const vsRaw = safeReadText(vsPath);
      if (vsRaw) {
        const servers = parseJsonc<{ servers?: Record<string, McpServerConfig> }>(vsRaw)?.servers;
        addMcpServers(servers, vsPath, vsRaw, 'copilot', 'workspace', 'Workspace VS Code MCP', items, pendingProbes);
      }
      continue;
    }

    // Windsurf's successor reads .devin/rules the same way as .windsurf/rules.
    if (depth === 0 && entry.name === '.devin') {
      const rulesDir = path.join(full, 'rules');
      for (const r of readDirEntries(rulesDir)) {
        if (r.isFile() && /\.(md|txt)$/i.test(r.name)) {
          scanRuleFile(path.join(rulesDir, r.name), `.devin/rules/${r.name}`, 'windsurf', 'workspace', items, [workspaceRoot], {
            capBytes: WINDSURF_WORKSPACE_RULE_CAP,
          });
        }
      }
      continue;
    }

    if (depth === 0 && entry.name === '.cursor') {
      // Cursor reads only .mdc rule files, including nested folders.
      const cRules = path.join(full, 'rules');
      // Plain .md files there are skipped by Cursor: scan them only to report that.
      for (const rel of listFilesRecursive(cRules, /\.mdc?$/i)) {
        scanRuleFile(path.join(cRules, rel), `.cursor/rules/${rel}`, 'cursor', 'workspace', items, [workspaceRoot], {
          ignoredReason: /\.md$/i.test(rel) ? 'Cursor only reads .mdc files in .cursor/rules; rename it to .mdc with frontmatter' : undefined,
        });
      }
      scanMcpConfigFile(path.join(full, 'mcp.json'), 'cursor', 'workspace', 'Workspace Cursor MCP', items, pendingProbes);
      continue;
    }

    if (depth === 0 && entry.name === '.github') {
      const copilot = path.join(full, 'copilot-instructions.md');
      if (fs.existsSync(copilot)) {
        scanRuleFile(copilot, '.github/copilot-instructions.md', 'copilot', 'workspace', items, [
          workspaceRoot,
        ]);
      }
      // Path-specific instructions: applyTo frontmatter makes them conditional.
      const instrDir = path.join(full, 'instructions');
      for (const rel of listFilesRecursive(instrDir, /\.instructions\.md$/i)) {
        scanRuleFile(path.join(instrDir, rel), `.github/instructions/${rel}`, 'copilot', 'workspace', items, [workspaceRoot]);
      }
      scanSkillsFolder(path.join(full, 'skills'), 'copilot', 'workspace', items);
      continue;
    }

    if (depth < 3 && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
      scanWorkspaceTree(workspaceRoot, full, depth + 1, items, pendingProbes);
    }
  }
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
export function claudeDefersMcp(
  toolSearch: string | undefined,
  upfrontMcpTokens: number,
  windowTokens = DEFAULT_WINDOW_TOKENS,
): boolean {
  const v = (toolSearch ?? '').trim().toLowerCase();
  if (v === 'false') return false;
  const auto = /^auto(?::(\d+(?:\.\d+)?))?$/.exec(v);
  if (auto) {
    const pct = auto[1] !== undefined ? Number(auto[1]) : 10;
    return upfrontMcpTokens >= (pct / 100) * windowTokens;
  }
  return true; // unset, 'true' or unknown values: deferred by default
}

function buildLensesAndAttention(
  items: ContextItem[],
  claudeToolSearch?: string,
  windowTokens = DEFAULT_WINDOW_TOKENS,
): {
  agentLenses: Record<string, AgentLensSummary>;
  attention: AttentionMetrics;
} {
  const agentLenses: Record<string, AgentLensSummary> = {};
  const lensCtx = buildLensContext(items);
  for (const item of items) item.lenses = LENSES.filter((l) => l !== 'all' && lensApplies(l, item, lensCtx));
  const isDeferrable = (item: ContextItem) =>
    item.category === 'mcp' && item.meta?.deferredTokens !== undefined && item.meta.alwaysLoad !== true;
  const claudeUpfrontMcp = items
    .filter((i) => i.enabled && i.lenses?.includes('claude') && isDeferrable(i))
    .reduce((acc, i) => acc + i.startupTokens, 0);
  const claudeDefers = claudeDefersMcp(claudeToolSearch, claudeUpfrontMcp, windowTokens);

  // Tag items once so every consumer (terminal, UI, MCP) uses the same lens math.
  for (const item of items) {
    const overrides: Record<string, number> = { ...(item.meta?.lensTokenOverrides ?? {}) };
    if (claudeDefers && isDeferrable(item) && item.lenses?.includes('claude')) {
      overrides.claude = Math.min(item.startupTokens, item.meta!.deferredTokens!);
    }
    if (Object.keys(overrides).length) item.lensStartupTokens = overrides;
    else delete item.lensStartupTokens;
  }

  for (const lens of LENSES) {
    let startupTokens = 0;
    let lazyTokens = 0;
    let activeCount = 0;
    let directiveCount = 0;
    let deferredMcpSavings = 0;

    for (const item of items) {
      if (!item.enabled || (lens !== 'all' && !item.lenses?.includes(lens))) continue;
      activeCount++;
      const cost = item.lensStartupTokens?.[lens] ?? item.startupTokens;
      startupTokens += cost;
      deferredMcpSavings += item.startupTokens - cost;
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
      windowPct: Number(((startupTokens / windowTokens) * 100).toFixed(2)),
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
      Math.max(0, windowTokens * 0.8 - allLens.startupTokens) /
        Math.max(1000, 3500 + allLens.startupTokens * 0.15),
    ),
  );

  return {
    agentLenses,
    attention: {
      totalDirectives: allLens.directiveCount,
      fluffTokens,
      windowPct200k: allLens.windowPct200k,
      windowPct: allLens.windowPct,
      windowTokens,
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
      // Only JSON configs: Codex uses TOML.
      if (/\.json$/i.test(item.path)) checkJsonc(item.path, path.basename(item.path));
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
  measured?: MeasuredUsage,
  windowOverride?: number,
): ScanReport {
  sortItems(items);
  const stack = detectWorkspaceStack(workspaceRoot);
  const profile = loadWorkspaceProfile(workspaceRoot);
  const windowTokens =
    windowOverride ?? profile?.contextWindow ?? (includeGlobal ? inferClaudeWindow(homeDir, workspaceRoot) : undefined) ?? DEFAULT_WINDOW_TOKENS;
  const { agentLenses, attention } = buildLensesAndAttention(
    items,
    resolveClaudeToolSearch(homeDir, workspaceRoot),
    windowTokens,
  );
  const parseIssues = collectParseIssuesForItems(items, workspaceRoot);
  const { diagnostics, healthScore, grade } = auditScan(
    workspaceRoot,
    stack,
    items,
    attention,
    telemetry,
    parseIssues,
    measured,
  );

  // Directive overload is a per-agent problem: scope it to the lenses that actually exceed it.
  for (const d of diagnostics) {
    if (d.code === 'INSTRUCTION_OVERLOAD') {
      d.lenses = LENSES.filter((l) => l !== 'all' && (agentLenses[l]?.directiveCount ?? 0) > 35);
    }
  }
  const splitCandidates = findSplitCandidates(workspaceRoot, items);
  const splitBackups = listSplitBackups(workspaceRoot);
  const summary = computeSummary(items, healthScore, grade);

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
    measured,
    windowTokens,
    profile,
  };
}

/**
 * Replaces transcript substring hits with exact tool_use counts for MCP servers
 * Claude Code can load in this workspace.
 */
function applyMeasuredHits(items: ContextItem[], telemetry: TelemetrySummary, measured?: MeasuredUsage): void {
  if (!measured) return;
  for (const item of items) {
    if (item.category !== 'mcp' || !item.meta?.serverName) continue;
    if (item.agent !== 'mcp' && item.agent !== 'claude') continue;
    const hits = measured.mcpServerSessions[normalizeMcpServerName(item.meta.serverName)] ?? 0;
    telemetry.itemHits[item.id] = hits;
    item.meta.sessionHits = hits;
  }
}

function collectEnvironmentBase(options: ScanOptions): {
  workspaceRoot: string;
  includeGlobal: boolean;
  homeDir: string;
  items: ContextItem[];
  pendingProbes: PendingMcpProbe[];
  telemetry: TelemetrySummary;
  measured?: MeasuredUsage;
} {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const includeGlobal = options.includeGlobal ?? true;
  const homeDir = options.homeDir ?? os.homedir();

  const items: ContextItem[] = [];
  const pendingProbes: PendingMcpProbe[] = [];

  if (includeGlobal) {
    scanGlobalAgents(homeDir, items, pendingProbes, workspaceRoot);
  }
  if (fs.existsSync(workspaceRoot)) {
    scanWorkspaceTree(workspaceRoot, workspaceRoot, 0, items, pendingProbes);
  }

  const telemetry = includeGlobal
    ? scanLocalSessionTelemetry(homeDir, items)
    : { sessionsScanned: 0, itemHits: {} };
  const hookPlugins = items.filter((i) => i.category === 'plugin' && i.agent === 'claude' && i.meta?.contextHooks?.length);
  const measured = includeGlobal
    ? scanMeasuredUsage(homeDir, workspaceRoot, hookPlugins.map((i) => i.name))
    : undefined;
  // What a plugin's hooks injected is real startup cost the static scan cannot see.
  for (const plugin of hookPlugins) {
    const tokens = (measured?.firstTurnBreakdown ?? [])
      .filter((s) => s.owner === plugin.name)
      .reduce((acc, s) => acc + s.tokens, 0);
    if (tokens > 0 && plugin.enabled) {
      plugin.meta = { ...plugin.meta, measuredHookTokens: tokens };
      plugin.startupTokens += tokens;
    }
  }
  applyMeasuredHits(items, telemetry, measured);
  scanClaudeAncestorsAndMemory(homeDir, workspaceRoot, items, includeGlobal);
  applyGeminiContextFileName(homeDir, workspaceRoot, includeGlobal, items);

  return { workspaceRoot, includeGlobal, homeDir, items, pendingProbes, telemetry, measured };
}

export function scanEnvironment(options: ScanOptions): ScanReport {
  const base = collectEnvironmentBase(options);
  return finalizeReport(base.workspaceRoot, base.homeDir, base.includeGlobal, base.items, base.telemetry, base.measured, options.windowTokens);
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
            : // Global servers never run inside the scanned repo: npx/uv/python would resolve packages from it.
              await probeMcpServer(p.serverName, p.config, p.scope === 'global' ? base.homeDir : base.workspaceRoot),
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
      applyMeasuredHits(base.items, base.telemetry, base.measured);
    }
  }

  return finalizeReport(base.workspaceRoot, base.homeDir, base.includeGlobal, base.items, base.telemetry, base.measured, options.windowTokens);
}
