import path from 'node:path';
import type { AgentKind, ContextItem } from '../types.js';

/** Every agent lens, in display order. The server tags each item with its lenses so the UI never re-derives them. */
export const LENSES = ['all', 'claude', 'cursor', 'copilot', 'codex', 'gemini', 'antigravity', 'windsurf', 'cline'] as const;
export type Lens = (typeof LENSES)[number];

// Which item owners each agent loads. 'shared' = AGENTS.md-style files, 'mcp' = workspace .mcp.json (Claude Code's file).
const LOADS: Record<Exclude<Lens, 'all'>, AgentKind[]> = {
  claude: ['claude', 'mcp'],
  cursor: ['cursor', 'shared'],
  copilot: ['copilot', 'shared'],
  codex: ['codex', 'shared'],
  gemini: ['gemini'],
  antigravity: ['antigravity', 'shared'],
  windsurf: ['windsurf', 'shared'],
  cline: ['cline', 'shared'],
};

const base = (item: ContextItem) => path.basename(item.path).toUpperCase();

export interface LensContext {
  /** Claude Code loads AGENTS.md only when no CLAUDE.md / .claude/CLAUDE.md / CLAUDE.local.md exists (code.claude.com/docs/en/memory). */
  claudeHasOwnMemoryFile: boolean;
}

export function buildLensContext(items: ContextItem[]): LensContext {
  return {
    claudeHasOwnMemoryFile: items.some(
      (i) =>
        i.agent === 'claude' &&
        i.category === 'rule' &&
        i.scope === 'workspace' &&
        !i.meta?.scopedSubdir && // only the cwd or folders above it count
        ['CLAUDE.MD', 'CLAUDE.LOCAL.MD'].includes(base(i)),
    ),
  };
}

export function lensApplies(lens: string, item: ContextItem, ctx?: LensContext): boolean {
  if (lens === 'all') return true;
  const loads = LOADS[lens as Exclude<Lens, 'all'>];
  if (!loads) return item.agent === lens;
  if (loads.includes(item.agent)) return true;
  if (item.category !== 'rule') return false;
  const name = base(item);
  // Gemini CLI reads GEMINI.md, or whatever settings context.fileName names (tagged by the scanner).
  if (lens === 'gemini') return item.meta?.geminiContext ?? name === 'GEMINI.MD';
  // Cline also reads .cursorrules and .windsurfrules (docs.cline.bot/features/cline-rules).
  if (lens === 'cline') return name === '.CURSORRULES' || name === '.WINDSURFRULES';
  if (lens === 'claude') return item.agent === 'shared' && name === 'AGENTS.MD' && ctx !== undefined && !ctx.claudeHasOwnMemoryFile;
  return false;
}
