import fs from 'node:fs';
import path from 'node:path';
import { findCrossAgentInconsistencies, findRuleConflicts, findVolatileRuleContent } from './ruleInsights.js';
import type {
  AttentionMetrics,
  ContextItem,
  Diagnostic,
  MeasuredUsage,
  StackProfile,
  TelemetrySummary,
} from '../types.js';

export interface ParseIssue {
  filePath: string;
  name: string;
  format: 'jsonc' | 'yaml';
  reason: string;
}

// antigravity.google/docs/rules: aggregate budget for global + always_on rules.
const ANTIGRAVITY_RULE_BUDGET = 20_000;

function safeRead(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

function stripFencedCode(md: string): string {
  return md.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '');
}

const KNOWN_FILE_EXT_RE =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|kt|kts|java|dart|md|json|jsonc|yaml|yml|toml|sh|ps1|css|scss|html|xml|sql|gradle|env)$/i;

const SUBDIR_SKIP = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'target',
  '.venv',
  'venv',
]);

function existsInWorkspaceOrSubdir(workspaceRoot: string, cleanRel: string): boolean {
  const resolved = path.resolve(workspaceRoot, cleanRel);
  const relCheck = path.relative(workspaceRoot, resolved);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return true;
  if (fs.existsSync(resolved)) return true;

  // Allow shorthand paths like `billing/core.js` when `server/billing/core.js` exists
  try {
    const entries = fs.readdirSync(workspaceRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || SUBDIR_SKIP.has(entry.name) || entry.name.startsWith('.')) {
        continue;
      }
      const subCand = path.resolve(workspaceRoot, entry.name, cleanRel);
      if (fs.existsSync(subCand)) return true;
    }
  } catch {
    // Ignore read errors
  }
  return false;
}

function extractDeadFileRefs(
  workspaceRoot: string,
  content: string,
): string[] {
  const clean = stripFencedCode(content);
  const dead: string[] = [];
  const seen = new Set<string>();
  const backtickRe = /`([^`\n]{3,160})`/g;

  let match: RegExpExecArray | null;
  while ((match = backtickRe.exec(clean)) !== null) {
    const token = match[1].trim();
    if (!token.includes('/')) continue;
    if (/^(https?:|file:|customization:|mailto:|~\/|\/)/i.test(token)) continue;
    if (/[*$<>{}\s]/.test(token)) continue;
    if (token.includes('...') || token.includes('…')) continue;
    if (!KNOWN_FILE_EXT_RE.test(token)) continue;

    const cleanRel = token.replace(/^\.\//, '');
    if (seen.has(cleanRel)) continue;
    seen.add(cleanRel);

    const resolved = path.resolve(workspaceRoot, cleanRel);
    const relCheck = path.relative(workspaceRoot, resolved);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;

    if (!existsInWorkspaceOrSubdir(workspaceRoot, cleanRel)) {
      dead.push(cleanRel);
    }
  }

  return dead;
}

function extractDeadScripts(
  workspaceRoot: string,
  content: string,
): string[] {
  const dead: string[] = [];
  const seen = new Set<string>();

  const pkgPath = path.join(workspaceRoot, 'package.json');
  const pkgRaw = safeRead(pkgPath);
  if (pkgRaw) {
    try {
      const parsed = JSON.parse(pkgRaw) as { scripts?: Record<string, string> };
      const scripts = parsed.scripts ?? {};
      const scriptRe = /\b(?:npm|pnpm)\s+run\s+([a-zA-Z0-9:_-]+)|\byarn\s+([a-zA-Z0-9:_-]+)\b/g;
      const builtinYarn = new Set(['install', 'add', 'remove', 'init', 'upgrade', 'why', 'dlx']);
      let match: RegExpExecArray | null;
      while ((match = scriptRe.exec(content)) !== null) {
        const name = match[1] ?? match[2];
        if (!name || (match[2] && builtinYarn.has(name)) || name.startsWith('-') || seen.has(name)) {
          continue;
        }
        seen.add(name);
        if (!(name in scripts)) {
          dead.push(name);
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  // Also check Makefile targets (`make <target>`) when Makefile exists
  const makefileRaw = safeRead(path.join(workspaceRoot, 'Makefile'));
  if (makefileRaw) {
    const declaredTargets = new Set<string>();
    for (const line of makefileRaw.split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_.-]+)\s*:(?!=)/.exec(line);
      if (m && !m[1].startsWith('.')) declaredTargets.add(m[1]);
    }
    const makeRe = /\bmake\s+([a-zA-Z0-9_.-]+)\b/g;
    let m: RegExpExecArray | null;
    while ((m = makeRe.exec(stripFencedCode(content))) !== null) {
      const target = m[1];
      if (!target || target.startsWith('-') || seen.has(`make:${target}`)) continue;
      seen.add(`make:${target}`);
      if (!declaredTargets.has(target)) {
        dead.push(`make ${target}`);
      }
    }
  }

  return dead;
}

const SECRET_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'sk-key', re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g },
  { label: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { label: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{25,}\b/g },
  { label: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { label: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/g },
  {
    label: 'hardcoded-secret',
    re: /\b(?:api_key|apikey|secret_key|access_token|password)\b\s*[:=]\s*["']([^"'\s]{14,})["']/gi,
  },
];

function isPlaceholderSecret(val: string): boolean {
  const lower = val.toLowerCase();
  return (
    lower.includes('your_') ||
    lower.includes('placeholder') ||
    lower.includes('example') ||
    lower.includes('changeme') ||
    lower.includes('xxxx') ||
    val.startsWith('${') ||
    val.startsWith('<')
  );
}

/** Reveals only a short prefix and the length, so reports never carry enough of a secret to use it. */
function maskSecret(raw: string): string {
  const clean = raw.trim();
  return `${clean.slice(0, Math.min(4, Math.floor(clean.length / 4)))}…(${clean.length} chars)`;
}

function findSecretsInText(content: string): string[] {
  const masked: string[] = [];
  const seen = new Set<string>();
  for (const { re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const candidate = (m[1] ?? m[0]).trim();
      if (isPlaceholderSecret(candidate)) continue;
      const mask = maskSecret(candidate);
      if (!seen.has(mask)) {
        seen.add(mask);
        masked.push(mask);
      }
    }
  }
  return masked;
}

function normalizeLinesForDup(content: string): Set<string> {
  const out = new Set<string>();
  for (const rawLine of content.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim().toLowerCase().replace(/\s+/g, ' ');
    if (line.length >= 16 && !line.startsWith('#')) {
      out.add(line);
    }
  }
  return out;
}

const STOPWORDS = new Set([
  'with', 'when', 'that', 'this', 'from', 'your', 'into', 'about', 'using',
  'used', 'uses', 'user', 'wants', 'asks', 'need', 'needs', 'should', 'must',
  'have', 'has', 'they', 'their', 'them', 'then', 'than', 'also', 'only',
  'such', 'more', 'most', 'some', 'over', 'other', 'each', 'work', 'working',
  'task', 'tasks', 'help', 'helps', 'tool', 'tools', 'skill', 'skills', 'code',
  'file', 'files', 'also', 'trigger', 'guidelines', 'procedures', 'always',
]);

function tokenizeDescription(desc: string): Set<string> {
  const tokens = new Set<string>();
  const matches = desc.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
  for (const w of matches) {
    if (!STOPWORDS.has(w)) tokens.add(w);
  }
  return tokens;
}

export function auditScan(
  workspaceRoot: string,
  stack: StackProfile,
  items: ContextItem[],
  attention?: AttentionMetrics,
  telemetry?: TelemetrySummary,
  parseIssues: ParseIssue[] = [],
  measured?: MeasuredUsage,
): { diagnostics: Diagnostic[]; healthScore: number; grade: string } {
  const diagnostics: Diagnostic[] = [];
  let diagIdx = 1;
  const nextId = () => `diag-${diagIdx++}`;

  const detectedSet = new Set(stack.detected);

  // 1 & 2. Plugin stack mismatch & missing recommended plugin
  for (const item of items) {
    if (item.category !== 'plugin') continue;
    const isGeneral = item.domainTags.includes('general');

    if (item.enabled && item.startupTokens > 0 && detectedSet.size > 0 && !isGeneral) {
      const overlaps = item.domainTags.some((t) => detectedSet.has(t));
      if (!overlaps) {
        const stackStr = stack.detected.join(', ');
        const domainStr = item.domainTags.join(', ');
        const savingsStr = item.startupTokens.toLocaleString('en-US');
        diagnostics.push({
          id: nextId(),
          code: 'STACK_MISMATCH',
          severity: item.startupTokens >= 500 ? 'warn' : 'info',
          title: `Stack mismatch: "${item.name}" is active`,
          message: `Detected workspace stack [${stackStr}] does not match plugin domain [${domainStr}].`,
          filePath: item.path,
          estimatedSavingsPerTurn: item.startupTokens,
          suggestion: `Disable "${item.name}" to save ~${savingsStr} tokens/turn.`,
          actionHint: item.meta?.customLink
            ? `Open ${item.meta.customLink} or run: agy plugin disable ${item.meta.pluginDir ?? item.name}`
            : undefined,
          params: {
            name: item.name,
            stack: stackStr,
            domains: domainStr,
            savings: savingsStr,
          },
        });
      }
    } else if (!item.enabled && detectedSet.size > 0 && !isGeneral) {
      const overlaps = item.domainTags.some((t) => detectedSet.has(t));
      if (overlaps) {
        const matchedStr = item.domainTags.filter((t) => detectedSet.has(t)).join(', ');
        diagnostics.push({
          id: nextId(),
          code: 'MISSING_RECOMMENDED_PLUGIN',
          severity: 'info',
          title: `Relevant plugin disabled: "${item.name}"`,
          message: `Plugin "${item.name}" matches detected stack [${matchedStr}] and is currently disabled.`,
          filePath: item.path,
          suggestion: `Enable "${item.name}" only while working on tasks that need it.`,
          actionHint: item.meta?.customLink
            ? `Open ${item.meta.customLink} to toggle`
            : undefined,
          params: {
            name: item.name,
            matched: matchedStr,
          },
        });
      }
    }
  }

  // 3. Silent 24 KB rule truncation check (any active rule)
  for (const item of items) {
    if (!item.enabled || !item.meta?.truncatedBytes || item.meta.truncatedBytes <= 0) continue;
    const tb = item.meta.truncatedBytes;
    const tl = item.meta.truncatedLines ?? 0;
    const capLens = item.meta.truncatedLens;
    const cap = item.meta.truncatedCapBytes ?? 24_000;
    const who = capLens ? `${capLens}'s ` : '';
    diagnostics.push({
      id: nextId(),
      code: 'RULE_TRUNCATED',
      severity: 'error',
      title: `Silent truncation in ${item.name} (${who}${cap.toLocaleString('en-US')}-byte cap)`,
      message: `${item.name} exceeds ${who}${cap.toLocaleString('en-US')}-byte rule cap by ${tb.toLocaleString('en-US')} bytes (~${tl} trailing lines are silently ignored).`,
      filePath: item.path,
      // A lens-only cap (e.g. Antigravity on a shared AGENTS.md) concerns only that lens.
      lenses: capLens ? [capLens] : undefined,
      estimatedSavingsPerTurn: Math.round(item.startupTokens * 0.4),
      suggestion: 'Move lower sections into progressive-disclosure SKILL.md files so critical rules are never cut off.',
      params: {
        name: item.name,
        truncatedBytes: tb.toLocaleString('en-US'),
        truncatedLines: tl,
      },
    });
  }

  // 4. Workspace rule checks: bloat, dead file refs / missing @imports, dead scripts, fluff
  const workspaceRules = items.filter(
    (i) =>
      i.scope === 'workspace' &&
      i.category === 'rule' &&
      i.enabled &&
      !i.meta?.conditional &&
      !i.meta?.scopedSubdir,
  );

  const ruleContents: Array<{ item: ContextItem; content: string }> = [];

  for (const rule of workspaceRules) {
    const content = safeRead(rule.path);
    if (!content) continue;
    ruleContents.push({ item: rule, content });

    if (rule.startupTokens > 3000 || rule.bytes > 24000) {
      diagnostics.push({
        id: nextId(),
        code: 'BLOATED_RULE_FILE',
        severity: 'error',
        title: `Severely bloated rule file: ${rule.name}`,
        message: `${rule.name} consumes ${rule.startupTokens.toLocaleString('en-US')} tokens (${rule.lines} lines, ${rule.bytes.toLocaleString('en-US')} bytes) on every single turn.`,
        filePath: rule.path,
        estimatedSavingsPerTurn: Math.round(rule.startupTokens * 0.6),
        suggestion: 'Split topic-specific sections into on-demand SKILL.md files using the Rule Splitter.',
        params: {
          variant: 'severe',
          name: rule.name,
          tokens: rule.startupTokens.toLocaleString('en-US'),
          lines: rule.lines,
          bytes: rule.bytes.toLocaleString('en-US'),
        },
      });
    } else if (rule.startupTokens > 1200 || rule.lines > 120) {
      diagnostics.push({
        id: nextId(),
        code: 'BLOATED_RULE_FILE',
        severity: 'warn',
        title: `Large always-on rule file: ${rule.name}`,
        message: `${rule.name} consumes ${rule.startupTokens.toLocaleString('en-US')} tokens (${rule.lines} lines) on every turn.`,
        filePath: rule.path,
        estimatedSavingsPerTurn: Math.round(rule.startupTokens * 0.45),
        suggestion: 'Move detailed runbooks or checklists into on-demand SKILL.md modules.',
        params: {
          name: rule.name,
          tokens: rule.startupTokens.toLocaleString('en-US'),
          lines: rule.lines,
        },
      });
    }

    const deadBackticks = extractDeadFileRefs(workspaceRoot, content);
    const missingImports = (rule.meta?.missingImports ?? []).map((p) => `@${p}`);
    const combinedDead = [...new Set([...deadBackticks, ...missingImports])];
    if (combinedDead.length > 0) {
      const filesStr =
        combinedDead.slice(0, 5).join(', ') +
        (combinedDead.length > 5 ? ` (+${combinedDead.length - 5} more)` : '');
      diagnostics.push({
        id: nextId(),
        code: 'DEAD_FILE_REFERENCE',
        severity: 'warn',
        title: `Stale file path reference(s) in ${rule.name}`,
        message: `Referenced path(s) not found on disk: ${filesStr}.`,
        filePath: rule.path,
        suggestion: 'Remove or update stale paths so agents do not waste turns searching for missing files.',
        params: {
          name: rule.name,
          files: filesStr,
        },
      });
    }

    const deadScripts = extractDeadScripts(workspaceRoot, content);
    if (deadScripts.length > 0) {
      const scriptsStr = deadScripts.join(', ');
      diagnostics.push({
        id: nextId(),
        code: 'DEAD_SCRIPT_REFERENCE',
        severity: 'warn',
        title: `Missing package.json script(s) in ${rule.name}`,
        message: `Rule references script(s) not present in package.json: ${scriptsStr}.`,
        filePath: rule.path,
        suggestion: 'Update script names in the rule file to avoid failed agent command attempts.',
        params: {
          name: rule.name,
          scripts: scriptsStr,
        },
      });
    }

    const fluffCount = rule.meta?.fluffCount ?? 0;
    const fluffTokens = rule.meta?.fluffTokens ?? 0;
    if (fluffCount >= 2 || fluffTokens >= 60) {
      diagnostics.push({
        id: nextId(),
        code: 'ZERO_SIGNAL_FLUFF',
        severity: fluffTokens >= 80 ? 'warn' : 'info',
        title: `Zero-signal filler lines in ${rule.name}`,
        message: `Found ${fluffCount} generic boilerplate instruction(s) (~${fluffTokens} tok/turn) that do not alter model behavior.`,
        filePath: rule.path,
        estimatedSavingsPerTurn: fluffTokens,
        suggestion: 'Remove vague platitudes (e.g., "write clean code", "follow best practices") and keep only concrete project constraints.',
        params: {
          name: rule.name,
          count: fluffCount,
          tokens: fluffTokens,
        },
      });
    }
  }

  // 5. Cross-agent conflict detection
  const alwaysTopics = new Map<string, { file: string; path: string }>();
  const neverTopics = new Map<string, { file: string; path: string }>();

  for (const { item, content } of ruleContents) {
    const clean = stripFencedCode(content);
    let m: RegExpExecArray | null;

    const alwaysRe = /\balways\s+(?:use|enable|require)\s+([a-z0-9_-]{3,30})\b/gi;
    while ((m = alwaysRe.exec(clean)) !== null) {
      alwaysTopics.set(m[1].toLowerCase(), { file: item.name, path: item.path });
    }

    const neverRe = /\b(?:never|do\s+not|don't)\s+(?:use|enable|require)\s+([a-z0-9_-]{3,30})\b/gi;
    while ((m = neverRe.exec(clean)) !== null) {
      neverTopics.set(m[1].toLowerCase(), { file: item.name, path: item.path });
    }
  }

  // Package manager / test runner / language told differently to agents that never load each other's files.
  // (Same-agent contradictions are RULE_CONFLICT.)
  for (const c of findCrossAgentInconsistencies(items)) {
    const detail = `${c.a.item.name}: "${c.a.option}" vs ${c.b.item.name}: "${c.b.option}"`;
    diagnostics.push({
      id: nextId(),
      code: 'CROSS_AGENT_CONFLICT',
      severity: 'warn',
      title: `Agents get different ${c.axis} instructions (${c.a.option} vs ${c.b.option})`,
      message: `Different agents are told different things: ${detail}. A team using both agents gets inconsistent changes.`,
      filePath: c.b.item.path,
      line: c.b.line,
      suggestion: 'Put the shared convention in AGENTS.md (or import one file from the others) so every agent gets the same answer.',
      params: { variant: c.axis === 'package-manager' ? 'pm' : 'axis', pms: `${c.a.option} vs ${c.b.option}`, detail, axis: c.axis },
      lenses: [...new Set([...(c.a.item.lenses ?? []), ...(c.b.item.lenses ?? [])])],
    });
  }

  for (const [topic, aInfo] of alwaysTopics.entries()) {
    const nInfo = neverTopics.get(topic);
    if (nInfo) {
      diagnostics.push({
        id: nextId(),
        code: 'CROSS_AGENT_CONFLICT',
        severity: 'error',
        title: `Contradictory rule for "${topic}"`,
        message: `${aInfo.file} says "always use ${topic}" while ${nInfo.file} says "never use ${topic}".`,
        filePath: nInfo.path,
        suggestion: `Resolve the contradiction around "${topic}" to prevent agent oscillation.`,
        params: {
          topic,
          alwaysFile: aInfo.file,
          neverFile: nInfo.file,
        },
      });
    }
  }

  // 6. Duplicate rule content across distinct always-on rule files
  for (let i = 0; i < ruleContents.length; i++) {
    for (let j = i + 1; j < ruleContents.length; j++) {
      const a = ruleContents[i];
      const b = ruleContents[j];
      const setA = normalizeLinesForDup(a.content);
      const setB = normalizeLinesForDup(b.content);
      if (setA.size < 4 || setB.size < 4) continue;

      let overlap = 0;
      for (const line of setA) {
        if (setB.has(line)) overlap++;
      }
      const ratio = overlap / Math.min(setA.size, setB.size);
      if (ratio >= 0.6) {
        const pct = Math.round(ratio * 100);
        const cheaper = Math.min(a.item.startupTokens, b.item.startupTokens);
        diagnostics.push({
          id: nextId(),
          code: 'DUPLICATE_RULE_CONTENT',
          severity: 'warn',
          title: `Duplicate instructions: ${a.item.name} & ${b.item.name}`,
          message: `${pct}% normalized line overlap between ${a.item.name} and ${b.item.name}.`,
          filePath: b.item.path,
          estimatedSavingsPerTurn: cheaper,
          suggestion: 'Consolidate into a single AGENTS.md (or reference one from the other) to avoid double-loading.',
          params: {
            fileA: a.item.name,
            fileB: b.item.name,
            pct,
          },
        });
      }
    }
  }

  // 7. MCP Schema Bloat (live probed or heavy plugin MCPs)
  for (const item of items) {
    if (!item.enabled) continue;
    const isMcpHeavy =
      (item.category === 'mcp' && item.startupTokens >= 3000) ||
      (item.category === 'plugin' && (item.meta?.mcpCount ?? 0) > 0 && item.startupTokens >= 3000);
    if (!isMcpHeavy) continue;

    const toolCount = item.meta?.mcpTools?.length ?? item.meta?.mcpCount ?? 1;
    const topTools = item.meta?.mcpTools?.length
      ? item.meta.mcpTools
          .slice(0, 3)
          .map((t) => `${t.name} (${t.tokens})`)
          .join(', ')
      : 'estimated schemas';
    diagnostics.push({
      id: nextId(),
      code: 'MCP_SCHEMA_BLOAT',
      severity: item.startupTokens >= 8000 ? 'error' : 'warn',
      title: `Heavy MCP tool schema load: ${item.name}`,
      message: `${item.name} exposes ${toolCount} tools consuming ${item.startupTokens.toLocaleString('en-US')} tokens/turn (${topTools}).`,
      filePath: item.path,
      estimatedSavingsPerTurn: item.startupTokens,
      suggestion: 'Disable unused MCP servers in this workspace or split heavy servers into project profiles.',
      params: {
        name: item.name,
        toolCount,
        tokens: item.startupTokens.toLocaleString('en-US'),
        topTools,
      },
    });
  }

  // 8. Instruction overload (attention dilution)
  const totalDirectives =
    attention?.totalDirectives ??
    items
      .filter((i) => i.enabled)
      .reduce((acc, i) => acc + (i.meta?.imperativeCount ?? 0), 0);
  if (totalDirectives > 35) {
    diagnostics.push({
      id: nextId(),
      code: 'INSTRUCTION_OVERLOAD',
      severity: totalDirectives > 70 ? 'error' : 'warn',
      title: `Instruction overload (${totalDirectives} hard directives)`,
      message: `Active always-on rules contain ${totalDirectives} strict directives (MUST/NEVER/ALWAYS), increasing middle-context instruction rot.`,
      suggestion: 'Keep global rules under ~35 strict imperatives and move workflow-specific rules into skills.',
      params: { count: totalDirectives },
    });
  }

  // 9. Skill routing linter (weak descriptions & trigger collisions)
  const skillFiles = items.filter(
    (i) =>
      i.enabled &&
      i.category === 'skill' &&
      path.basename(i.path).toUpperCase() === 'SKILL.MD',
  );
  for (const sk of skillFiles) {
    if (sk.scope !== 'workspace') continue;
    const desc = (sk.meta?.description ?? '').trim();
    if (desc.length < 25) {
      diagnostics.push({
        id: nextId(),
        code: 'WEAK_SKILL_DESCRIPTION',
        severity: 'info',
        title: `Weak trigger description in skill "${sk.name}"`,
        message: `Skill "${sk.name}" has a missing or overly short description (${desc.length} chars), making automatic routing unreliable.`,
        filePath: sk.path,
        suggestion: 'Write a clear "Use when..." trigger description with concrete keywords and file/task patterns.',
        params: {
          name: sk.name,
          length: desc.length,
        },
      });
    }
  }

  const tokenizedSkills = skillFiles
    .map((sk) => ({
      item: sk,
      tokens: tokenizeDescription(sk.meta?.description ?? ''),
    }))
    .filter((x) => x.tokens.size >= 4);

  for (let i = 0; i < tokenizedSkills.length; i++) {
    for (let j = i + 1; j < tokenizedSkills.length; j++) {
      const a = tokenizedSkills[i];
      const b = tokenizedSkills[j];
      let inter = 0;
      for (const w of a.tokens) {
        if (b.tokens.has(w)) inter++;
      }
      const union = a.tokens.size + b.tokens.size - inter;
      const jaccard = union > 0 ? inter / union : 0;
      if (jaccard >= 0.65) {
        const pct = Math.round(jaccard * 100);
        diagnostics.push({
          id: nextId(),
          code: 'SKILL_TRIGGER_COLLISION',
          severity: 'warn',
          title: `Skill trigger overlap: "${a.item.name}" & "${b.item.name}"`,
          message: `Skill descriptions share ${pct}% keyword overlap, which can cause the agent to trigger the wrong skill.`,
          filePath: b.item.path,
          suggestion: 'Clarify the boundary in each SKILL.md description ("Use for X; do not use for Y").',
          params: {
            skillA: a.item.name,
            skillB: b.item.name,
            pct,
          },
        });
      }
    }
  }

  // 10. Local session telemetry: unused high-cost items
  if (telemetry && telemetry.sessionsScanned >= 5) {
    for (const item of items) {
      if (!item.enabled || item.startupTokens < 250) continue;
      if (item.category !== 'plugin' && item.category !== 'skill' && item.category !== 'mcp') {
        continue;
      }
      const hits = telemetry.itemHits[item.id] ?? item.meta?.sessionHits ?? 0;
      if (hits === 0) {
        diagnostics.push({
          id: nextId(),
          code: 'UNUSED_HIGH_COST_ITEM',
          severity: 'warn',
          title: `Unused high-cost item: "${item.name}"`,
          message: `Active item "${item.name}" costs ${item.startupTokens.toLocaleString('en-US')} tok/turn but had 0 hits across ${telemetry.sessionsScanned} scanned local sessions.`,
          filePath: item.path,
          estimatedSavingsPerTurn: item.startupTokens,
          suggestion: `Disable "${item.name}" by default and enable it only for sessions that actually need it.`,
          actionHint: item.meta?.customLink
            ? `Open ${item.meta.customLink} or run: agy plugin disable ${item.meta.pluginDir ?? item.name}`
            : undefined,
          params: {
            name: item.name,
            tokens: item.startupTokens.toLocaleString('en-US'),
            sessions: telemetry.sessionsScanned,
          },
        });
      }
    }
  }

  // 11. Malformed JSONC / unclosed YAML frontmatter
  for (const issue of parseIssues) {
    diagnostics.push({
      id: nextId(),
      code: 'MALFORMED_CONFIG',
      severity: issue.format === 'jsonc' ? 'error' : 'warn',
      title: `Malformed ${issue.format} in ${issue.name}`,
      message: `${issue.name} could not be parsed cleanly (${issue.reason}), so the agent may silently ignore it.`,
      filePath: issue.filePath,
      suggestion: 'Fix the syntax error (trailing quote, invalid JSON, or unclosed YAML --- fence).',
      params: {
        name: issue.name,
        format: issue.format.toUpperCase(),
        reason: issue.reason,
      },
    });
  }

  // 12. Secret / credential leak scan across active workspace files and MCP configs
  const checkedSecretPaths = new Set<string>();
  for (const item of items) {
    if (!item.enabled || checkedSecretPaths.has(item.path)) continue;
    if (item.scope !== 'workspace' && item.category !== 'mcp') continue;
    if (item.category === 'plugin') continue;
    checkedSecretPaths.add(item.path);
    const raw = safeRead(item.path);
    if (!raw) continue;
    const found = findSecretsInText(raw);
    if (found.length > 0) {
      const maskedStr = found.slice(0, 3).join(', ');
      diagnostics.push({
        id: nextId(),
        code: 'SECRET_IN_CONTEXT',
        severity: 'error',
        title: `Potential secret leaked in ${item.name}`,
        message: `Detected hardcoded credential/token (${maskedStr}) in ${item.name}; this is sent to the LLM on every turn.`,
        filePath: item.path,
        suggestion: 'Remove the secret immediately, rotate it if exposed, and reference an environment variable instead.',
        params: {
          name: item.name,
          masked: maskedStr,
        },
      });
    }
  }

  // 13. MCP tool name collision across active probed MCP items
  const toolOwners = new Map<string, Set<string>>();
  for (const item of items) {
    if (!item.enabled || !item.meta?.mcpTools?.length) continue;
    for (const tool of item.meta.mcpTools) {
      const owners = toolOwners.get(tool.name) ?? new Set<string>();
      owners.add(item.name);
      toolOwners.set(tool.name, owners);
    }
  }
  const collisions = [...toolOwners.entries()].filter(([, owners]) => owners.size >= 2);
  if (collisions.length > 0) {
    const toolsStr = collisions
      .slice(0, 4)
      .map(([name]) => name)
      .join(', ');
    const detailStr = collisions
      .slice(0, 3)
      .map(([name, owners]) => `${name}: ${[...owners].join(' & ')}`)
      .join('; ');
    diagnostics.push({
      id: nextId(),
      code: 'MCP_TOOL_COLLISION',
      severity: 'warn',
      title: `MCP tool name collision: ${toolsStr}`,
      message: `Multiple active MCP servers expose identically named tool(s) (${detailStr}), which can confuse tool routing.`,
      suggestion: 'Disable one of the overlapping MCP servers or keep only the server needed for this workspace.',
      params: {
        tools: toolsStr,
        detail: detailStr,
      },
    });
  }

  // 14. Contradicting directives loaded into the same agent
  for (const c of findRuleConflicts(items)) {
    const where = (d: typeof c.a) => `${d.item.name}:${d.line}`;
    diagnostics.push({
      id: nextId(),
      code: 'RULE_CONFLICT',
      severity: 'warn',
      title: `Conflicting rules (${c.axis}): ${c.a.option} vs ${c.b.option}`,
      message: `${where(c.a)} says "${c.a.text}" but ${where(c.b)} says "${c.b.text}". The agent gets both and follows either one unpredictably.`,
      filePath: c.a.item.path,
      line: c.a.line,
      suggestion: 'Keep one instruction and delete the other, or scope one of them to the subdirectory where it applies.',
      params: { axis: c.axis, optionA: c.a.option, optionB: c.b.option, whereA: where(c.a), whereB: where(c.b), textA: c.a.text, textB: c.b.text },
    });
  }

  // 15. Content that changes between sessions inside always-on rules (prompt cache churn)
  for (const v of findVolatileRuleContent(items)) {
    const where = v.line ? `${v.item.name}:${v.line}` : v.item.name;
    diagnostics.push({
      id: nextId(),
      code: 'VOLATILE_RULE_CONTENT',
      severity: 'info',
      title: `Changing content in always-on rule: ${where}`,
      message: `${where} contains a ${v.label} ("${v.sample}"). Each change rewrites the cached prompt prefix, so the next sessions pay a cache write (~1.25x input price) instead of a cache read (~0.1x).`,
      filePath: v.item.path,
      line: v.line,
      suggestion: 'Move status, dates and progress notes out of always-on rules (e.g. into a skill or a file the agent reads on demand).',
      params: { where, label: v.label, sample: v.sample },
    });
  }

  // 17. Rule files the owning agent silently skips (wrong extension, missing frontmatter)
  for (const item of items) {
    const reason = item.meta?.ignoredReason;
    if (!reason) continue;
    diagnostics.push({
      id: nextId(),
      code: 'RULE_IGNORED',
      severity: 'warn',
      title: `Rule file is silently ignored: ${item.name}`,
      message: `${item.name} is never loaded. ${reason}.`,
      filePath: item.path,
      suggestion: reason,
      params: { name: item.name, reason },
    });
  }

  // 18. Antigravity demotes the largest always-on rules once they exceed a 20,000-token aggregate budget
  const agRules = items.filter(
    (i) => i.enabled && i.category === 'rule' && i.startupTokens > 0 && i.lenses?.includes('antigravity'),
  );
  const agTotal = agRules.reduce((acc, i) => acc + (i.lensStartupTokens?.antigravity ?? i.startupTokens), 0);
  if (agTotal > ANTIGRAVITY_RULE_BUDGET) {
    diagnostics.push({
      id: nextId(),
      code: 'RULE_BUDGET_EXCEEDED',
      severity: 'warn',
      title: `Antigravity rule budget exceeded: ${agTotal.toLocaleString('en-US')} / ${ANTIGRAVITY_RULE_BUDGET.toLocaleString('en-US')} tokens`,
      message: `Always-on rules for Antigravity total ${agTotal.toLocaleString('en-US')} tokens; above ${ANTIGRAVITY_RULE_BUDGET.toLocaleString('en-US')} it replaces the largest files with pointers the agent must read on demand, so those rules are no longer always applied.`,
      suggestion: 'Split the largest rules into model_decision rules or skills so the ones that must always apply stay under the budget.',
      params: { total: agTotal.toLocaleString('en-US'), budget: ANTIGRAVITY_RULE_BUDGET.toLocaleString('en-US') },
      lenses: ['antigravity'],
    });
  }

  // 16. Real prompt cache hit ratio from the agent's own transcripts
  if (measured && measured.sessions >= 3 && measured.cacheHitRatio < 0.6) {
    const pct = Math.round(measured.cacheHitRatio * 100);
    diagnostics.push({
      id: nextId(),
      code: 'CACHE_HIT_LOW',
      severity: 'warn',
      title: `Low prompt cache hit ratio: ${pct}%`,
      message: `Across ${measured.sessions} recent Claude Code sessions in this workspace only ${pct}% of prompt tokens were served from cache; healthy agent sessions are usually above 80%.`,
      suggestion: 'Look for VOLATILE_RULE_CONTENT findings, MCP servers that connect late or change their tool list, and hooks that inject changing text at session start.',
      params: { pct, sessions: measured.sessions },
    });
  }

  // Compute transparent health score (0-100)
  const activeStartupTokens = items
    .filter((i) => i.enabled)
    .reduce((acc, i) => acc + i.startupTokens, 0);

  let score = 100;
  for (const d of diagnostics) {
    if (d.severity === 'error') score -= 18;
    else if (d.severity === 'warn') score -= 9;
    else score -= 2;
  }

  if (activeStartupTokens > 8000) score -= 20;
  else if (activeStartupTokens > 4000) score -= 10;
  else if (activeStartupTokens > 2000) score -= 4;

  score = Math.max(0, Math.min(100, score));

  const grade =
    score >= 95
      ? 'A+'
      : score >= 88
        ? 'A'
        : score >= 78
          ? 'B'
          : score >= 65
            ? 'C'
            : score >= 50
              ? 'D'
              : 'F';

  return { diagnostics, healthScore: score, grade };
}
