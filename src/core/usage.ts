import fs from 'node:fs';
import path from 'node:path';
import type { InjectedContextSource, MeasuredUsage } from '../types.js';
import { estimateTokens } from './tokenizer.js';

const MAX_SESSIONS = 20;
// shortcut: files above this are skipped to bound scan time; stream-parse them if users hit it.
const MAX_FILE_BYTES = 64 * 1024 * 1024;

/** Claude Code stores sessions under ~/.claude/projects/<cwd with every non-alphanumeric char as '-'>. */
export function claudeProjectDirName(workspaceRoot: string): string {
  return path.resolve(workspaceRoot).replace(/[^A-Za-z0-9]/g, '-');
}

/** Normalizes an MCP server name the way Claude Code embeds it in `mcp__<server>__<tool>`. */
export function normalizeMcpServerName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
}

interface Usage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

type Attachment = Record<string, unknown> & { type?: string };

const asText = (v: unknown): string =>
  typeof v === 'string' ? v : Array.isArray(v) ? v.filter((x) => typeof x === 'string').join('\n') : '';

/**
 * Maps one transcript attachment (Claude Code's own record of what it injected) to
 * context sources. Best-effort: the format is internal, unknown shapes are skipped.
 */
function injectedSources(a: Attachment, hookOwners: string[] = []): InjectedContextSource[] {
  const src = (kind: InjectedContextSource['kind'], label: string, text: string): InjectedContextSource[] =>
    text ? [{ kind, label, tokens: estimateTokens(text) }] : [];
  switch (a.type) {
    case 'prompt_snapshot':
      return src('system-prompt', 'Agent system prompt', asText(a.systemPrompt));
    case 'hook_success': {
      // Hook commands can embed tokens (curl -H "Authorization: ..."), so only the hook name is reported.
      const text = asText(a.content);
      const lower = text.toLowerCase();
      // Heuristic: a plugin that declares a context hook and whose name appears in the injected text owns it.
      const owner = hookOwners.find((n) => n.length >= 4 && lower.includes(n.toLowerCase()));
      const label = String(a.hookName ?? a.hookEvent ?? 'hook');
      return src('hook', owner ? `${label} · ${owner}` : label, text).map((x) => (owner ? { ...x, owner } : x));
    }
    case 'instructions': {
      // CLAUDE.md files, rules and auto-memory exactly as Claude Code loaded them.
      const files = Array.isArray(a.files) ? (a.files as Array<{ path?: unknown; type?: unknown; content?: unknown }>) : [];
      return files.flatMap((f) =>
        src('instructions', `${String(f.type ?? 'Memory')}: ${path.basename(String(f.path ?? '?'))}`, asText(f.content)),
      );
    }
    case 'skill_listing':
      return src('skills', `Skill listing (${String(a.skillCount ?? '?')} skills)`, asText(a.content));
    case 'agent_listing_delta':
      return src('agents', 'Subagent listing', asText(a.addedLines));
    case 'deferred_tools_delta': {
      const lines = Array.isArray(a.addedLines) ? a.addedLines : [];
      return src('deferred-tools', `Deferred tool names (${lines.length})`, asText(lines));
    }
    case 'mcp_instructions_delta': {
      const names = Array.isArray(a.addedNames) ? a.addedNames : [];
      const blocks = Array.isArray(a.addedBlocks) ? a.addedBlocks : [];
      return blocks.flatMap((b, i) =>
        src('mcp-instructions', `MCP server instructions: ${String(names[i] ?? i)}`, asText(b)),
      );
    }
    default:
      return [];
  }
}

function sameDir(a: string, b: string): boolean {
  const n = (p: string) => {
    const r = path.resolve(p).split(path.sep).join('/').replace(/\/+$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return n(a) === n(b);
}

function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

/**
 * Reads the workspace's recent Claude Code transcripts (read-only) and returns
 * API-reported numbers: real turn-1 prompt size, cache hit ratio, and which MCP
 * servers were actually called. Returns undefined when no transcripts exist.
 */
export function scanMeasuredUsage(
  homeDir: string,
  workspaceRoot: string,
  hookOwners: string[] = [],
): MeasuredUsage | undefined {
  const dir = path.join(homeDir, '.claude', 'projects', claudeProjectDirName(workspaceRoot));
  let files: Array<{ file: string; mtimeMs: number; size: number }>;
  try {
    files = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
      .map((e) => {
        const file = path.join(dir, e.name);
        const st = fs.statSync(file);
        return { file, mtimeMs: st.mtimeMs, size: st.size };
      })
      .filter((f) => f.size > 0 && f.size <= MAX_FILE_BYTES)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_SESSIONS);
  } catch {
    return undefined;
  }

  const turn1: number[] = [];
  const models = new Set<string>();
  const mcpServerSessions: Record<string, number> = {};
  let cacheRead = 0;
  let totalInput = 0;
  let sessions = 0;
  let breakdown: InjectedContextSource[] | undefined;
  let unexplained: number | undefined;

  for (const { file } of files) {
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    let first: number | undefined;
    const seenMsg = new Set<string>();
    const serversThisSession = new Set<string>();
    let foreign = false;
    let cwdChecked = false;
    let sessionCacheRead = 0;
    let sessionInput = 0;
    // Only the newest session gets a source breakdown (what the agent saw before its first reply).
    const collect: InjectedContextSource[] | undefined = breakdown === undefined ? [] : undefined;

    for (const line of raw.split('\n')) {
      if (collect && first === undefined && (line.includes('"attachment"') || line.includes('"api-request-shape"'))) {
        let e: { type?: string; attachment?: Attachment; shape?: { tools?: unknown[] } } | undefined;
        try {
          e = JSON.parse(line);
        } catch {
          e = undefined;
        }
        if (e?.type === 'attachment' && e.attachment) {
          collect.push(...injectedSources(e.attachment, hookOwners));
          continue;
        }
        if (e?.type === 'api-request-shape' && Array.isArray(e.shape?.tools)) {
          // Only the first request shape: later ones repeat the same tools.
          if (!collect.some((s) => s.kind === 'tool-schemas')) {
            const tools = e.shape.tools;
            collect.push({ kind: 'tool-schemas', label: `Tool schemas sent upfront (${tools.length} tools)`, tokens: estimateTokens(JSON.stringify(tools)) });
          }
          continue;
        }
        // Any other line (e.g. an assistant message that merely contains the word) falls through.
      }
      // Cheap prefilter: only assistant entries carry usage and tool_use blocks.
      if (!line.includes('"assistant"')) continue;
      let entry: {
        type?: string;
        cwd?: string;
        isSidechain?: boolean;
        message?: { id?: string; model?: string; usage?: Usage; content?: unknown };
      };
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.type !== 'assistant' || !entry.message) continue;
      const msg = entry.message;

      if (Array.isArray(msg.content)) {
        for (const block of msg.content as Array<{ type?: string; name?: string }>) {
          if (block?.type === 'tool_use' && typeof block.name === 'string' && block.name.startsWith('mcp__')) {
            const server = block.name.slice(5).split('__')[0];
            if (server) serversThisSession.add(normalizeMcpServerName(server));
          }
        }
      }

      // Folder names collide ("a b" and "a-b" map to the same dir): trust the session's own cwd,
      // and decide before anything from this session is counted.
      if (!cwdChecked && typeof entry.cwd === 'string') {
        cwdChecked = true;
        if (!sameDir(entry.cwd, workspaceRoot)) {
          foreign = true;
          break;
        }
      }
      // One API response is logged as several entries (one per content block); count usage once.
      const u = msg.usage;
      if (!u || (msg.id && seenMsg.has(msg.id))) continue;
      if (msg.id) seenMsg.add(msg.id);
      const prompt =
        (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      sessionCacheRead += u.cache_read_input_tokens ?? 0;
      sessionInput += prompt;
      if (first === undefined && !entry.isSidechain && prompt > 0) {
        first = prompt;
        if (msg.model && !msg.model.startsWith('<')) models.add(msg.model);
      }
    }

    if (foreign || first === undefined) continue;
    cacheRead += sessionCacheRead;
    totalInput += sessionInput;
    if (collect) {
      breakdown = collect.sort((x, y) => y.tokens - x.tokens);
      unexplained = Math.max(0, first - breakdown.reduce((acc, s) => acc + s.tokens, 0));
    }
    sessions++;
    turn1.push(first);
    for (const s of serversThisSession) mcpServerSessions[s] = (mcpServerSessions[s] ?? 0) + 1;
  }

  if (sessions === 0) return undefined;
  return {
    agent: 'claude',
    sessions,
    medianTurn1Tokens: median(turn1),
    cacheHitRatio: totalInput > 0 ? Number((cacheRead / totalInput).toFixed(3)) : 0,
    models: [...models],
    mcpServerSessions,
    firstTurnBreakdown: breakdown?.length ? breakdown : undefined,
    unexplainedTokens: breakdown?.length ? unexplained : undefined,
  };
}
