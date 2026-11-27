import type { McpServerConfig } from './mcpInspector.js';

type TomlValue = string | boolean | string[] | undefined;

function parseString(tok: string): string {
  if (tok.startsWith("'")) return tok.slice(1, -1); // literal string: no escapes
  try {
    return JSON.parse(tok) as string;
  } catch {
    return tok.slice(1, -1);
  }
}

function parseValue(v: string): TomlValue {
  const s = v.trim();
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.startsWith('"') || s.startsWith("'")) {
    const m = /^("(?:[^"\\]|\\.)*"|'[^']*')/.exec(s);
    return m ? parseString(m[1]) : undefined;
  }
  if (s.startsWith('[')) {
    return (s.match(/"(?:[^"\\]|\\.)*"|'[^']*'/g) ?? []).map(parseString);
  }
  return undefined;
}

/**
 * Reads `[mcp_servers.<name>]` (and `[mcp_servers.<name>.env]`) tables from a Codex config.toml.
 * shortcut: not a TOML parser; handles string/bool/string-array values incl. multi-line arrays,
 * which is what Codex MCP configs use. Inline env tables are ignored.
 */
export function parseCodexMcpServers(toml: string): Record<string, McpServerConfig & { enabled?: boolean }> {
  const out: Record<string, McpServerConfig & { enabled?: boolean }> = {};
  let current: string | null = null;
  let inEnv = false;
  const lines = toml.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;

    const sec = /^\[\s*mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(\.env)?\s*\]$/.exec(line);
    if (sec) {
      current = sec[1] ?? sec[2] ?? sec[3];
      inEnv = Boolean(sec[4]);
      out[current] ??= {};
      continue;
    }
    if (line.startsWith('[')) {
      current = null;
      continue;
    }
    if (!current) continue;

    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    let rawVal = kv[2];
    // Multi-line array: keep reading until the closing bracket.
    if (rawVal.trim().startsWith('[') && !rawVal.includes(']')) {
      while (i + 1 < lines.length && !rawVal.includes(']')) rawVal += ' ' + lines[++i].trim();
    }
    const val = parseValue(rawVal);
    const entry = out[current];
    if (inEnv) {
      if (typeof val === 'string') (entry.env ??= {})[kv[1]] = val;
    } else if (kv[1] === 'command' && typeof val === 'string') entry.command = val;
    else if (kv[1] === 'args' && Array.isArray(val)) entry.args = val;
    else if (kv[1] === 'url' && typeof val === 'string') entry.url = val;
    else if (kv[1] === 'enabled' && typeof val === 'boolean') entry.enabled = val;
  }
  return out;
}
