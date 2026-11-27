import fs from 'node:fs';
import type { ContextItem } from '../types.js';

/** A single affirmative directive found in an always-on rule file. */
export interface RuleDirective {
  axis: string;
  option: string;
  item: ContextItem;
  line: number;
  text: string;
}

interface Axis {
  axis: string;
  /** Global regexes whose group 1 is the chosen option. */
  capture: RegExp[];
  /** Maps a captured value to its canonical option. */
  normalize?: (v: string) => string;
  /** Only consider lines matching this. */
  lineMustInclude?: RegExp;
  /** Patterns that already express a negative ("no semicolons") skip the negation guard. */
  negativeOption?: string;
}

const TOOL_END = '(?![\\w-])'; // "npm-run-all" is not npm
const AXES: Axis[] = [
  {
    axis: 'package-manager',
    capture: [
      new RegExp(`\\b(?:use|using|prefer|always use|run (?:it )?with|via)\\s+(npm|pnpm|yarn|bun)${TOOL_END}`, 'giu'),
      new RegExp(`\\b(npm|pnpm|yarn|bun)${TOOL_END}\\s+kullan(?!ma)`, 'giu'), // "pnpm kullan", not "npm kullanma"
    ],
  },
  {
    axis: 'test-runner',
    capture: [
      new RegExp(`\\b(?:use|using|prefer|write tests? (?:with|in|using))\\s+(jest|vitest|mocha|pytest|unittest)${TOOL_END}`, 'giu'),
      new RegExp(`\\b(jest|vitest|mocha|pytest|unittest)${TOOL_END}\\s+kullan(?!ma)`, 'giu'),
    ],
  },
  {
    axis: 'reply-language',
    capture: [
      /\b(?:respond|reply|answer|write|communicate|talk)\s+(?:to (?:me|the user)\s+)?(?:only\s+|always\s+)?in\s+(english|turkish|german|spanish|french)\b/giu,
      /(t[üu]rk[çc]e|[iİ]ngilizce)\s+(?:yanıt|cevap|konuş|yaz)/giu,
      /yanıt\p{L}*\s+(t[üu]rk[çc]e|[iİ]ngilizce)/giu,
    ],
    normalize: (v) => {
      const s = v.toLocaleLowerCase('tr');
      if (s.startsWith('t')) return 'turkish';
      if (s.endsWith('ngilizce')) return 'english';
      return s;
    },
  },
  {
    axis: 'indent-style',
    capture: [/\b(?:use|indent with|indent using|prefer)\s+(tabs?|(?:\d+\s+|two\s+|four\s+)?spaces)\b/giu],
    normalize: (v) => (v.toLowerCase().startsWith('tab') ? 'tabs' : 'spaces'),
  },
  {
    axis: 'indent-width',
    capture: [/\b(2|two|4|four)[- ]spaces?\b/giu],
    normalize: (v) => (/^(2|two)$/i.test(v) ? '2 spaces' : '4 spaces'),
    lineMustInclude: /indent/i,
  },
  {
    axis: 'quotes',
    capture: [/\b(?:use|prefer|always use)\s+(single|double)[- ]quotes?\b/giu],
    normalize: (v) => `${v.toLowerCase()} quotes`,
  },
  {
    axis: 'semicolons',
    capture: [
      /\b(no|omit|avoid|without|never use|don't use|do not use)\s+semicolons?\b/giu,
      /\b(use|always use|require|always add|add)\s+semicolons?\b/giu,
    ],
    normalize: (v) => (/^(use|always use|require|always add|add)$/i.test(v) ? 'semicolons' : 'no semicolons'),
    negativeOption: 'no semicolons',
  },
];

// Negation must sit right before the verb ("don't use npm"); "instead of yarn use bun" stays affirmative.
const NEGATION_BEFORE = /\b(?:don't|do not|never|avoid|not|no longer|stop|used to|we used to)\s+$/i;

function stripNonInstructions(md: string): string {
  // Keep line numbers stable: blank out fenced blocks and HTML comments instead of removing them.
  const blank = (m: string) => m.replace(/[^\n]/g, '');
  return md.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, blank).replace(/<!--[\s\S]*?-->/g, blank);
}

function isAlwaysOnRule(item: ContextItem): boolean {
  return item.enabled && item.category === 'rule' && item.startupTokens > 0 && !item.meta?.conditional;
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

export function extractDirectives(item: ContextItem, raw: string): RuleDirective[] {
  const out: RuleDirective[] = [];
  const lines = stripNonInstructions(raw).split(/\r?\n/);
  lines.forEach((text, idx) => {
    // Indented code blocks and table rows are examples/data, not instructions.
    if (!text.trim() || /^( {4}|\t)/.test(text) || text.trim().startsWith('|')) return;
    for (const ax of AXES) {
      if (ax.lineMustInclude && !ax.lineMustInclude.test(text)) continue;
      const found = new Set<string>();
      for (const re of ax.capture) {
        for (const m of text.matchAll(re)) {
          const option = ax.normalize ? ax.normalize(m[1]) : m[1].toLowerCase();
          const negated = option !== ax.negativeOption && NEGATION_BEFORE.test(text.slice(0, m.index));
          if (!negated) found.add(option);
        }
      }
      // One line naming both choices is a scoped rule ("TS: single quotes; JSON: double"), not a conflict.
      if (found.size === 1) {
        out.push({ axis: ax.axis, option: [...found][0], item, line: idx + 1, text: text.trim() });
      }
    }
  });
  return out;
}

/** Two items reach the same agent's context. */
function coLoaded(a: ContextItem, b: ContextItem): boolean {
  if (a.lenses && b.lenses) return a.lenses.some((l) => b.lenses!.includes(l));
  return a.agent === b.agent || a.agent === 'shared' || b.agent === 'shared';
}

export interface RuleConflict {
  axis: string;
  a: RuleDirective;
  b: RuleDirective;
}

/**
 * Always-on rule files that the same agent loads together and that give opposite instructions.
 * Contradictions inside one file are skipped: they are usually scoped sections (monorepo folders).
 */
function collectDirectives(items: ContextItem[]): RuleDirective[] {
  const directives: RuleDirective[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!isAlwaysOnRule(item) || seen.has(item.path)) continue;
    seen.add(item.path);
    const raw = readText(item.path);
    if (raw) directives.push(...extractDirectives(item, raw));
  }
  return directives;
}

/**
 * Files that different agents load (never together) giving different answers on the same axis,
 * e.g. CLAUDE.md says pnpm and .cursorrules says npm: a team using both gets inconsistent work.
 */
export function findCrossAgentInconsistencies(items: ContextItem[]): RuleConflict[] {
  const directives = collectDirectives(items);
  const out: RuleConflict[] = [];
  const reported = new Set<string>();
  for (let i = 0; i < directives.length; i++) {
    for (let j = i + 1; j < directives.length; j++) {
      const a = directives[i];
      const b = directives[j];
      if (a.axis !== b.axis || a.option === b.option || a.item.path === b.item.path || coLoaded(a.item, b.item)) continue;
      const key = [a.axis, [a.option, b.option].sort().join('|')].join('::');
      if (reported.has(key)) continue;
      reported.add(key);
      out.push({ axis: a.axis, a, b });
    }
  }
  return out;
}

export function findRuleConflicts(items: ContextItem[]): RuleConflict[] {
  const directives = collectDirectives(items);
  const conflicts: RuleConflict[] = [];
  const reported = new Set<string>();
  for (let i = 0; i < directives.length; i++) {
    for (let j = i + 1; j < directives.length; j++) {
      const a = directives[i];
      const b = directives[j];
      if (a.axis !== b.axis || a.option === b.option || a.item.path === b.item.path || !coLoaded(a.item, b.item)) continue;
      const key = [a.axis, a.item.path, b.item.path, [a.option, b.option].sort().join('|')].join('::');
      if (reported.has(key)) continue;
      reported.add(key);
      conflicts.push({ axis: a.axis, a, b });
    }
  }
  return conflicts;
}

const EXAMPLE_LINE = /\b(?:e\.g\.|for example|example|look(?:s)? like|format)\b/i;
const VOLATILE_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'timestamp', re: /\b20\d\d-\d\d-\d\d[T ]\d\d:\d\d/ },
  // A status label followed by a value ("Last updated: 27 Nov"), not prose ("updated on every deploy").
  {
    label: 'dated status line',
    re: /\b(?:last updated|updated (?:on|at)|generated (?:on|at)|son güncelleme)\s*[:\-–]\s*(?:\d|today|yesterday|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/iu,
  },
  { label: 'current-state line', re: /\btoday is\b|\bcurrent (?:date|sprint|branch|status|iteration|task)\s*[:\-–]\s*\S/i },
  // Log-style entries at the start of a line ("Session 12: refactored auth"), not "Run session 2: ...".
  { label: 'session log entry', re: /^\s*(?:[-*]\s*)?(?:session|iteration|sprint)\s*(?:#|no\.?|number)?\s*\d+\s*:/i },
];

const VOLATILE_IMPORT_RE =
  /(?:^|[/\\])(?:changelog|todo|progress|status|notes|session-notes|session-log|scratch(?:pad)?)\.(?:md|txt)$|\.log$/i;

export interface VolatileFinding {
  item: ContextItem;
  label: string;
  sample: string;
  line?: number;
}

/**
 * Always-on rule content that changes between sessions: every edit changes the cached
 * prompt prefix, so new sessions and parallel subagents pay a cache write instead of a read.
 */
export function findVolatileRuleContent(items: ContextItem[]): VolatileFinding[] {
  const out: VolatileFinding[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!isAlwaysOnRule(item) || seen.has(item.path)) continue;
    seen.add(item.path);
    const raw = readText(item.path);
    if (!raw) continue;
    const lines = stripNonInstructions(raw).split(/\r?\n/);
    for (const { label, re } of VOLATILE_PATTERNS) {
      const idx = lines.findIndex((l) => re.test(l) && !/^( {4}|\t)/.test(l) && !EXAMPLE_LINE.test(l));
      if (idx >= 0) {
        out.push({ item, label, sample: lines[idx].trim().slice(0, 80), line: idx + 1 });
        break; // one finding per file is enough to act on
      }
    }
    for (const imp of item.meta?.imports ?? []) {
      if (VOLATILE_IMPORT_RE.test(imp)) out.push({ item, label: 'volatile @import', sample: `@${imp}` });
    }
  }
  return out;
}
