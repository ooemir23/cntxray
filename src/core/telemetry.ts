import fs from 'node:fs';
import path from 'node:path';
import type { ContextItem, TelemetrySummary } from '../types.js';

const MAX_SESSIONS = 25;
const SLICE_BYTES = 96 * 1024;

interface SessionCandidate {
  filePath: string;
  mtimeMs: number;
}

function collectJsonlFiles(
  dir: string,
  depth: number,
  maxDepth: number,
  out: SessionCandidate[],
): void {
  if (depth > maxDepth || !fs.existsSync(dir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(full, depth + 1, maxDepth, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
      try {
        const st = fs.statSync(full);
        if (st.size > 0) {
          out.push({ filePath: full, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Ignore stat failures
      }
    }
  }
}

function readTranscriptSample(filePath: string): string {
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    fd = fs.openSync(filePath, 'r');
    if (st.size <= SLICE_BYTES * 2) {
      const buf = Buffer.alloc(st.size);
      fs.readSync(fd, buf, 0, st.size, 0);
      return buf.toString('utf8');
    }
    const head = Buffer.alloc(SLICE_BYTES);
    const tail = Buffer.alloc(SLICE_BYTES);
    fs.readSync(fd, head, 0, SLICE_BYTES, 0);
    fs.readSync(fd, tail, 0, SLICE_BYTES, st.size - SLICE_BYTES);
    return head.toString('utf8') + '\n' + tail.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore
      }
    }
  }
}

function buildItemPatterns(item: ContextItem): string[] {
  const needles = new Set<string>();

  if (item.category === 'plugin') {
    if (item.meta?.pluginDir && item.meta.pluginDir.length >= 3) {
      needles.add(item.meta.pluginDir.toLowerCase());
    }
    if (item.name && item.name.length >= 4) {
      needles.add(item.name.toLowerCase());
    }
  } else if (item.category === 'skill') {
    const cleanName = item.name.replace(/^\//, '').toLowerCase();
    if (cleanName.length >= 3) needles.add(cleanName);
    const dirName = path.basename(path.dirname(item.path)).toLowerCase();
    if (dirName.length >= 3 && dirName !== 'skills' && dirName !== 'commands') {
      needles.add(dirName);
    }
  } else if (item.category === 'mcp') {
    const serverPart = item.name.includes(':')
      ? item.name.split(':').slice(1).join(':').trim().toLowerCase()
      : item.name.toLowerCase();
    if (serverPart.length >= 3) {
      needles.add(`mcp__${serverPart}`);
      needles.add(serverPart);
    }
    if (item.meta?.mcpTools) {
      for (const tool of item.meta.mcpTools.slice(0, 10)) {
        if (tool.name.length >= 4) needles.add(tool.name.toLowerCase());
      }
    }
  }

  return [...needles];
}

/**
 * Reads up to 25 recent local `.jsonl` session transcripts (read-only) under
 * `~/.claude/projects` and `~/.gemini/antigravity/brain` to measure how many
 * sessions actually referenced each plugin, skill, or MCP server.
 */
export function scanLocalSessionTelemetry(
  homeDir: string,
  items: ContextItem[],
): TelemetrySummary {
  const roots = [
    path.join(homeDir, '.claude', 'projects'),
    path.join(homeDir, '.gemini', 'antigravity', 'brain'),
  ];

  const candidates: SessionCandidate[] = [];
  for (const root of roots) {
    collectJsonlFiles(root, 0, 3, candidates);
  }

  if (candidates.length === 0) {
    return { sessionsScanned: 0, itemHits: {} };
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const recent = candidates.slice(0, MAX_SESSIONS);

  const tracked = items
    .filter((i) => i.category === 'plugin' || i.category === 'skill' || i.category === 'mcp')
    .map((item) => ({ item, patterns: buildItemPatterns(item) }))
    .filter((t) => t.patterns.length > 0);

  const itemHits: Record<string, number> = {};
  for (const { item } of tracked) {
    itemHits[item.id] = 0;
  }

  for (const session of recent) {
    const sample = readTranscriptSample(session.filePath).toLowerCase();
    if (!sample) continue;

    for (const { item, patterns } of tracked) {
      if (patterns.some((pat) => sample.includes(pat))) {
        itemHits[item.id] = (itemHits[item.id] ?? 0) + 1;
      }
    }
  }

  for (const item of items) {
    if (item.id in itemHits) {
      item.meta = {
        ...(item.meta ?? {}),
        sessionHits: itemHits[item.id],
      };
    }
  }

  return {
    sessionsScanned: recent.length,
    itemHits,
  };
}
