export type FrontmatterValue = string | boolean | string[];

export interface ParsedFrontmatter {
  data: Record<string, FrontmatterValue>;
  body: string;
}

export interface MarkdownSection {
  heading: string;
  raw: string;
  body: string;
  startLine: number;
  endLine: number;
}

/**
 * Safely strips JSONC single-line comments, block comments, and trailing commas
 * outside of string literals, then parses JSON.
 */
export function parseJsonc<T = unknown>(raw: string): T | null {
  if (!raw || !raw.trim()) return null;

  let out = '';
  let inString = false;
  let stringChar = '"';
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === stringChar) {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      stringChar = '"';
      out += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }

    out += ch;
  }

  // Strip trailing commas before } or ] outside strings
  let cleaned = '';
  inString = false;
  escaped = false;

  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) {
        j++;
      }
      if (out[j] === '}' || out[j] === ']') {
        continue;
      }
    }

    cleaned += ch;
  }

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    return null;
  }
}

function unquote(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseScalar(raw: string): FrontmatterValue {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(',')
      .map((s) => unquote(s))
      .filter((s) => s.length > 0);
  }
  return unquote(trimmed);
}

/**
 * Parses YAML frontmatter blocks delimited by `---`, supporting folded/literal
 * multiline scalars (`>`, `>-`, `|`, `|-`), quoted strings, booleans, and simple lists.
 */
export function parseFrontmatter(md: string): ParsedFrontmatter {
  const normalized = md.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n') && normalized !== '---') {
    return { data: {}, body: md };
  }

  const lines = normalized.split('\n');
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    return { data: {}, body: md };
  }

  const yamlLines = lines.slice(1, endIdx);
  const body = lines.slice(endIdx + 1).join('\n');
  const data: Record<string, FrontmatterValue> = {};

  let i = 0;
  while (i < yamlLines.length) {
    const line = yamlLines[i];
    if (!line.trim() || line.trim().startsWith('#')) {
      i++;
      continue;
    }

    const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!keyMatch) {
      i++;
      continue;
    }

    const key = keyMatch[1];
    const rest = keyMatch[2].trim();

    // Multiline block scalar (>-, >, |-, |)
    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const isFolded = rest.startsWith('>');
      const collected: string[] = [];
      i++;
      let baseIndent = -1;
      while (i < yamlLines.length) {
        const sub = yamlLines[i];
        if (!sub.trim()) {
          collected.push('');
          i++;
          continue;
        }
        const indentMatch = /^(\s+)/.exec(sub);
        if (!indentMatch) break;
        if (baseIndent === -1) baseIndent = indentMatch[1].length;
        collected.push(sub.slice(Math.min(baseIndent, indentMatch[1].length)));
        i++;
      }
      const joined = isFolded
        ? collected
            .map((l) => l.trim())
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim()
        : collected.join('\n').trimEnd();
      data[key] = joined;
      continue;
    }

    // YAML list items under empty value
    if (rest === '') {
      const listItems: string[] = [];
      let j = i + 1;
      while (j < yamlLines.length) {
        const sub = yamlLines[j];
        if (!sub.trim()) {
          j++;
          continue;
        }
        const listMatch = /^\s*-\s+(.*)$/.exec(sub);
        if (listMatch) {
          listItems.push(unquote(listMatch[1]));
          j++;
        } else {
          break;
        }
      }
      if (listItems.length > 0) {
        data[key] = listItems;
        i = j;
        continue;
      }
      data[key] = '';
      i++;
      continue;
    }

    data[key] = parseScalar(rest);
    i++;
  }

  return { data, body };
}

/**
 * Splits markdown into preamble and top-level H2 (`## `) sections,
 * ignoring `## ` lines inside fenced code blocks (``` or ~~~).
 */
export function extractH2Sections(md: string): {
  preamble: string;
  sections: MarkdownSection[];
} {
  const normalized = md.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  let inFence = false;
  let fenceChar = '';
  const headingIndices: Array<{ lineIdx: number; heading: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const ch = trimmed[0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (fenceChar === ch) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }

    if (!inFence) {
      const h2Match = /^##\s+(.+?)\s*$/.exec(line);
      if (h2Match) {
        headingIndices.push({ lineIdx: i, heading: h2Match[1].trim() });
      }
    }
  }

  if (headingIndices.length === 0) {
    return { preamble: normalized, sections: [] };
  }

  const preamble = lines.slice(0, headingIndices[0].lineIdx).join('\n');
  const sections: MarkdownSection[] = [];

  for (let s = 0; s < headingIndices.length; s++) {
    const start = headingIndices[s].lineIdx;
    const end =
      s + 1 < headingIndices.length ? headingIndices[s + 1].lineIdx - 1 : lines.length - 1;
    const slice = lines.slice(start, end + 1);
    sections.push({
      heading: headingIndices[s].heading,
      raw: slice.join('\n'),
      body: slice.slice(1).join('\n').trim(),
      startLine: start + 1,
      endLine: end + 1,
    });
  }

  return { preamble, sections };
}
