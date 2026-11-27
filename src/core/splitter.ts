import fs from 'node:fs';
import path from 'node:path';
import type { ContextItem, SplitBackupInfo, SplitCandidate } from '../types.js';
import { extractH2Sections } from './parsers.js';
import { estimateTokens } from './tokenizer.js';

const BACKUP_DIR = '.cntxray-backups';

const MANDATORY_HEADING_RE =
  /\b(mandatory|always[- ]on|critical|invariant|core\s+rules|every\s+session|startup|zorunlu)\b/i;

const ALWAYS_ON_LINE_RE =
  /(?<![\p{L}\p{N}_])(start\s+every\s+session|every\s+session|before\s+every|whenever\s+project\s+rules\s+change|keep\s+.*\bsynchronized|always\s+run\s+before|on\s+every\s+turn|at\s+session\s+start|her\s+oturum|her\s+değişiklik(?:ten\s+sonra)?|her\s+yanıtta|her\s+zaman)(?![\p{L}\p{N}_])/iu;

const GUARDRAIL_LINE_RE =
  /(?<![\p{L}\p{N}_])(kullanılamaz|içe\s+aktaramaz|birlikte\s+artır|yazılmaz|cannot\s+import|must\s+not\s+(?:use|import|modify)|never\s+use|do\s+not\s+use|don't\s+use|forbidden|yasak)(?![\p{L}\p{N}_])/iu;

const GENERIC_SLUGS = new Set([
  'yapi',
  'mimari',
  'genel',
  'kurallar',
  'notlar',
  'architecture',
  'structure',
  'overview',
  'rules',
  'notes',
  'guide',
  'guidelines',
  'project',
  'setup',
  'config',
]);

const GENERIC_PREFIX_TOKENS = new Set([
  'project',
  'workspace',
  'rules',
  'gemini',
  'claude',
  'agents',
  'proje',
  'antigravity',
  'cursor',
  'copilot',
  'readme',
]);

function transliterateTurkish(input: string): string {
  return input
    .replace(/ğ/g, 'g')
    .replace(/Ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/Ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/Ş/g, 's')
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .replace(/ö/g, 'o')
    .replace(/Ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/Ç/g, 'c');
}

function toSlug(heading: string): string {
  const base = transliterateTurkish(heading)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || 'extracted-rule';
}

function deriveProjectPrefix(
  workspaceRoot: string,
  preambleOrHead: string,
): { label: string; slug: string } {
  const h1Match = /^#\s+(.+)$/m.exec(preambleOrHead);
  if (h1Match) {
    const rawH1 = h1Match[1].replace(/[`*_]/g, '').trim();
    const primary = rawH1.split(/\s+[—–-]\s+|:/)[0]?.trim() || '';
    const primarySlug = toSlug(primary);
    if (
      primary &&
      primary.length <= 32 &&
      !GENERIC_PREFIX_TOKENS.has(primarySlug) &&
      primarySlug !== 'extracted-rule'
    ) {
      return { label: primary, slug: primarySlug };
    }
  }

  const folder = path.basename(path.resolve(workspaceRoot));
  const folderSlug = toSlug(folder);
  if (
    folder &&
    !GENERIC_PREFIX_TOKENS.has(folderSlug) &&
    !/^(tmp|temp|cntxray-|ws$|workspace$)/i.test(folder) &&
    folderSlug !== 'extracted-rule'
  ) {
    return { label: folder, slug: folderSlug };
  }

  return { label: '', slug: '' };
}

function extractModulePaths(text: string): string[] {
  const clean = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '');
  const re = /`([A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8})`/g;
  const found: string[] = [];
  const seen = new Set<string>();

  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    const mod = m[1].trim();
    if (seen.has(mod) || mod.includes('...')) continue;
    seen.add(mod);
    found.push(mod);
    if (found.length >= 8) break;
  }
  return found;
}

function truncateAtWordBoundary(text: string, maxLen: number): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxLen) {
    const trimmedEnd = cleaned.replace(/[,:;\-–—\s]+$/, '');
    return /[.!?]$/.test(trimmedEnd) ? trimmedEnd : `${trimmedEnd}.`;
  }
  const slice = cleaned.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  let cut = lastSpace > Math.floor(maxLen * 0.45) ? slice.slice(0, lastSpace) : slice;
  const lastOpenParen = cut.lastIndexOf('(');
  const lastCloseParen = cut.lastIndexOf(')');
  if (lastOpenParen > lastCloseParen && lastOpenParen > 20) {
    cut = cut.slice(0, lastOpenParen);
  }
  const tidy = cut.replace(/[,:;\-–—(\s]+$/, '');
  return /[.!?]$/.test(tidy) ? tidy : `${tidy}.`;
}

function deriveDescription(
  heading: string,
  body: string,
  projectLabel = '',
): string {
  const cleanHeading =
    heading
      .replace(/\s*\([^)]*\)\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || heading;

  const isGenericHeading = GENERIC_SLUGS.has(toSlug(cleanHeading));
  const scopeLabel =
    isGenericHeading &&
    projectLabel &&
    !cleanHeading.toLowerCase().includes(projectLabel.toLowerCase())
      ? `${projectLabel} ${cleanHeading}`
      : cleanHeading;

  const modules = extractModulePaths(body);

  const cleanBody = body
    .replace(/```[\s\S]*?```/g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, ''))
    .join(' ')
    .replace(/[#>*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const firstSentence = cleanBody.split(/(?<=[.!?])\s+/)[0] ?? '';

  if (modules.length >= 2) {
    const modList = modules.join(', ');
    return `Use when working on ${scopeLabel} (${modList}) or modifying these modules.`;
  }

  if (firstSentence.length >= 20) {
    const summary = truncateAtWordBoundary(firstSentence, 130);
    return `Use when working on ${scopeLabel}: ${summary}`;
  }
  return `Use when tasks involve ${scopeLabel} procedures or guidelines.`;
}

function isSplitTargetRule(item: ContextItem): boolean {
  if (
    item.scope !== 'workspace' ||
    item.category !== 'rule' ||
    !item.enabled ||
    item.meta?.conditional ||
    item.meta?.scopedSubdir
  ) {
    return false;
  }
  const base = path.basename(item.path).toUpperCase();
  return base === 'AGENTS.MD' || base === 'CLAUDE.MD' || base === 'GEMINI.MD';
}

function targetSkillRootForRule(workspaceRoot: string, rulePath: string): string {
  const base = path.basename(rulePath).toUpperCase();
  if (base === 'CLAUDE.MD') {
    return path.join(workspaceRoot, '.claude', 'skills');
  }
  return path.join(workspaceRoot, '.agents', 'skills');
}

interface BoldBulletBlock {
  heading: string;
  raw: string;
  body: string;
  startIdx: number;
  endIdx: number;
}

function cleanBoldHeading(rawTitle: string): string {
  const withoutColon = rawTitle.replace(/[:：]\s*$/, '').trim();
  const withoutParen = withoutColon.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  const primary = withoutParen.split(/\s+[—–-]\s+/)[0]?.trim() || withoutParen;
  return primary.slice(0, 64).trim();
}

function extractBoldBulletBlocks(md: string): {
  lines: string[];
  blocks: BoldBulletBlock[];
} {
  const normalized = md.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks: BoldBulletBlock[] = [];

  let inFence = false;
  let fenceChar = '';
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmedStart = line.trimStart();
    if (trimmedStart.startsWith('```') || trimmedStart.startsWith('~~~')) {
      const ch = trimmedStart[0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (fenceChar === ch) {
        inFence = false;
        fenceChar = '';
      }
      i++;
      continue;
    }

    if (!inFence) {
      const bulletMatch = /^-\s+\*\*([^*]{4,140})\*\*(.*)$/.exec(line);
      if (bulletMatch) {
        const startIdx = i;
        let endIdx = i;
        let j = i + 1;
        while (j < lines.length) {
          const next = lines[j];
          if (/^\s+\S/.test(next)) {
            endIdx = j;
            j++;
            continue;
          }
          if (next.trim() === '') {
            let k = j + 1;
            while (k < lines.length && lines[k].trim() === '') k++;
            if (k < lines.length && /^\s+\S/.test(lines[k])) {
              endIdx = k;
              j = k + 1;
              continue;
            }
          }
          break;
        }

        const rawSlice = lines.slice(startIdx, endIdx + 1);
        const firstRest = bulletMatch[2].replace(/^[:：\s]+/, '').trim();
        const subLines = rawSlice.slice(1).map((l) => l.replace(/^ {2}/, ''));
        const body = [firstRest, ...subLines]
          .filter((x, idx) => idx > 0 || x.length > 0)
          .join('\n')
          .trim();
        blocks.push({
          heading: cleanBoldHeading(bulletMatch[1]),
          raw: rawSlice.join('\n'),
          body,
          startIdx,
          endIdx,
        });
        i = endIdx + 1;
        continue;
      }
    }
    i++;
  }

  return { lines, blocks };
}

function normalizePreservedLine(line: string): string {
  const trimmed = line.trim();
  if (/^(?:[-*+]|\d+\.)\s+/.test(trimmed)) {
    return trimmed;
  }
  return `- ${trimmed}`;
}

function buildSkillPointerLine(slug: string, extractedBody: string): string {
  const modules = extractModulePaths(extractedBody);
  if (modules.length >= 2) {
    return `- Details (${modules.slice(0, 5).join(', ')}) moved to skill \`${slug}\`.`;
  }
  return `- Details moved to skill \`${slug}\`.`;
}

function partitionAlwaysOnLines(body: string): {
  preservedLines: string[];
  extractedBody: string;
  extractedNonEmptyCount: number;
} {
  const bodyLines = body.split(/\r?\n/);
  const preservedLines: string[] = [];
  const extractedLines: string[] = [];

  for (const line of bodyLines) {
    if (
      line.trim() &&
      (ALWAYS_ON_LINE_RE.test(line) || GUARDRAIL_LINE_RE.test(line))
    ) {
      preservedLines.push(normalizePreservedLine(line));
    } else {
      extractedLines.push(line);
    }
  }

  const extractedNonEmptyCount = extractedLines.filter((l) => l.trim().length > 0).length;
  const extractedBody = extractedLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { preservedLines, extractedBody, extractedNonEmptyCount };
}

function resolveCandidateSlug(
  heading: string,
  projectSlug: string,
  usedSlugs: Set<string>,
): string {
  const baseSlug = toSlug(heading);
  const smartBase =
    GENERIC_SLUGS.has(baseSlug) &&
    projectSlug &&
    !baseSlug.startsWith(`${projectSlug}-`)
      ? `${projectSlug}-${baseSlug}`.slice(0, 48)
      : baseSlug;

  let slug = smartBase;
  let suffix = 2;
  while (usedSlugs.has(slug)) {
    slug = `${smartBase}-${suffix++}`;
  }
  usedSlugs.add(slug);
  return slug;
}

export function findSplitCandidates(
  workspaceRoot: string,
  items: ContextItem[],
): SplitCandidate[] {
  const candidates: SplitCandidate[] = [];
  const usedSlugs = new Set<string>();
  let idx = 1;

  for (const item of items) {
    if (!isSplitTargetRule(item)) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(item.path, 'utf8');
    } catch {
      continue;
    }

    const skillRoot = targetSkillRootForRule(workspaceRoot, item.path);
    const { preamble, sections } = extractH2Sections(raw);
    const projectPrefix = deriveProjectPrefix(
      workspaceRoot,
      preamble || raw.split(/\r?\n/).slice(0, 15).join('\n'),
    );

    if (sections.length > 0) {
      for (let s = 0; s < sections.length; s++) {
        const sec = sections[s];
        const secLines = sec.raw.split('\n').length;
        const beforeTokens = estimateTokens(sec.raw);

        if (beforeTokens < 180 && secLines < 25) continue;

        const { preservedLines, extractedBody, extractedNonEmptyCount } =
          partitionAlwaysOnLines(sec.body);
        if (extractedNonEmptyCount === 0) continue;

        const extractedTokens = estimateTokens(extractedBody);
        if (extractedTokens < 120 && extractedNonEmptyCount < 15) continue;

        const slug = resolveCandidateSlug(sec.heading, projectPrefix.slug, usedSlugs);
        const targetSkillPath = path.join(skillRoot, slug, 'SKILL.md');
        if (fs.existsSync(targetSkillPath)) continue;

        const description = deriveDescription(
          sec.heading,
          extractedBody,
          projectPrefix.label,
        );
        const skillMarkdown = [
          '---',
          `name: ${slug}`,
          `description: ${JSON.stringify(description)}`,
          '---',
          '',
          `# ${sec.heading}`,
          '',
          extractedBody,
          '',
        ].join('\n');

        const pointerLine = buildSkillPointerLine(slug, extractedBody);
        const preservedBlock = [
          `## ${sec.heading}`,
          '',
          ...preservedLines,
          pointerLine,
        ].join('\n');

        const updatedSections = sections
          .map((other, idx2) => (idx2 === s ? preservedBlock : other.raw))
          .filter((part) => part.length > 0);
        const parts = [preamble.trimEnd(), ...updatedSections].filter((part) => part.length > 0);
        const updatedRuleContent = parts.length > 0 ? parts.join('\n\n').trimEnd() + '\n' : '';

        const frontmatterStartup = estimateTokens(`${slug}: ${description}`) + 14;
        const preservedTokens = estimateTokens(preservedBlock);
        const afterTokens = frontmatterStartup + preservedTokens;
        const savedPerTurn = Math.max(0, beforeTokens - afterTokens);

        if (savedPerTurn <= 0) continue;

        const hasMandatoryWarning =
          MANDATORY_HEADING_RE.test(sec.heading) || preservedLines.length > 0;

        candidates.push({
          id: `split-${idx++}`,
          sourcePath: item.path,
          sourceRelativePath: path.relative(workspaceRoot, item.path).replace(/\\/g, '/'),
          targetSkillPath,
          targetSkillRelativePath: path
            .relative(workspaceRoot, targetSkillPath)
            .replace(/\\/g, '/'),
          heading: sec.heading,
          slug,
          sectionLines: secLines,
          beforeTokens,
          afterTokens,
          savedPerTurn,
          saved30Turns: savedPerTurn * 30,
          skillMarkdown,
          updatedRuleContent,
          preservedAlwaysOnLines: preservedLines.length,
          hasMandatoryWarning,
        });
      }
      continue;
    }

    const { lines: docLines, blocks } = extractBoldBulletBlocks(raw);
    for (const blk of blocks) {
      const secLines = blk.raw.split('\n').length;
      const beforeTokens = estimateTokens(blk.raw);
      if (beforeTokens < 180 && secLines < 15) continue;

      const { preservedLines, extractedBody, extractedNonEmptyCount } =
        partitionAlwaysOnLines(blk.body);
      if (extractedNonEmptyCount === 0) continue;

      const extractedTokens = estimateTokens(extractedBody);
      if (extractedTokens < 120 && extractedNonEmptyCount < 10) continue;

      const slug = resolveCandidateSlug(blk.heading, projectPrefix.slug, usedSlugs);
      const targetSkillPath = path.join(skillRoot, slug, 'SKILL.md');
      if (fs.existsSync(targetSkillPath)) continue;

      const description = deriveDescription(
        blk.heading,
        extractedBody,
        projectPrefix.label,
      );
      const skillMarkdown = [
        '---',
        `name: ${slug}`,
        `description: ${JSON.stringify(description)}`,
        '---',
        '',
        `# ${blk.heading}`,
        '',
        extractedBody,
        '',
      ].join('\n');

      const pointerLine = buildSkillPointerLine(slug, extractedBody);
      const preservedBlockLines = [...preservedLines, pointerLine];

      const updatedLines = [
        ...docLines.slice(0, blk.startIdx),
        ...preservedBlockLines,
        ...docLines.slice(blk.endIdx + 1),
      ];
      const updatedRuleContent =
        updatedLines
          .join('\n')
          .replace(/\n{3,}/g, '\n\n')
          .trimEnd() + '\n';

      const frontmatterStartup = estimateTokens(`${slug}: ${description}`) + 14;
      const preservedTokens = estimateTokens(preservedBlockLines.join('\n'));
      const afterTokens = frontmatterStartup + preservedTokens;
      const savedPerTurn = Math.max(0, beforeTokens - afterTokens);

      if (savedPerTurn <= 0) continue;

      const hasMandatoryWarning =
        MANDATORY_HEADING_RE.test(blk.heading) || preservedLines.length > 0;

      candidates.push({
        id: `split-${idx++}`,
        sourcePath: item.path,
        sourceRelativePath: path.relative(workspaceRoot, item.path).replace(/\\/g, '/'),
        targetSkillPath,
        targetSkillRelativePath: path
          .relative(workspaceRoot, targetSkillPath)
          .replace(/\\/g, '/'),
        heading: blk.heading,
        slug,
        sectionLines: secLines,
        beforeTokens,
        afterTokens,
        savedPerTurn,
        saved30Turns: savedPerTurn * 30,
        skillMarkdown,
        updatedRuleContent,
        preservedAlwaysOnLines: preservedLines.length,
        hasMandatoryWarning,
      });
    }
  }

  return candidates.sort((a, b) => b.savedPerTurn - a.savedPerTurn);
}

/** realpath of the deepest existing ancestor, so a symlinked folder can't point writes outside the workspace. */
function realpathExisting(p: string): string {
  let cur = p;
  const rest: string[] = [];
  while (!fs.existsSync(cur)) {
    // existsSync is false for a dangling symlink, and writing would follow it outside the workspace.
    let dangling = false;
    try {
      dangling = fs.lstatSync(cur).isSymbolicLink();
    } catch {
      // truly missing: keep walking up
    }
    if (dangling) throw new Error(`Refusing to write through a dangling symbolic link: ${cur}`);
    const parent = path.dirname(cur);
    if (parent === cur) return p;
    rest.unshift(path.basename(cur));
    cur = parent;
  }
  try {
    return path.join(fs.realpathSync(cur), ...rest);
  } catch {
    return p;
  }
}

function assertInsideWorkspace(workspaceRoot: string, targetPath: string): string {
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(realpathExisting(resolvedRoot), realpathExisting(resolvedTarget));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing path outside workspace root: ${targetPath}`);
  }
  return resolvedTarget;
}

interface StoredSplitBackup {
  slug: string;
  sourceRelativePath: string;
  targetSkillRelativePath: string;
  originalRuleContent: string;
  /** Rule content right after the split; revert refuses to clobber later edits unless forced. */
  appliedRuleContent?: string;
  createdAt: string;
}

export function listSplitBackups(workspaceRoot: string): SplitBackupInfo[] {
  const dir = path.join(path.resolve(workspaceRoot), BACKUP_DIR);
  if (!fs.existsSync(dir)) return [];

  const list: SplitBackupInfo[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const raw = fs.readFileSync(path.join(dir, entry.name), 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredSplitBackup>;
      if (
        typeof parsed.slug === 'string' &&
        typeof parsed.sourceRelativePath === 'string' &&
        typeof parsed.targetSkillRelativePath === 'string'
      ) {
        list.push({
          slug: parsed.slug,
          sourceRelativePath: parsed.sourceRelativePath,
          targetSkillRelativePath: parsed.targetSkillRelativePath,
          createdAt:
            typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
        });
      }
    } catch {
      // Ignore corrupt backup files
    }
  }

  list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return list;
}

export function applySplitCandidate(
  workspaceRoot: string,
  candidate: SplitCandidate,
  overwrite = false,
): { targetSkillPath: string; sourcePath: string } {
  const safeSource = assertInsideWorkspace(workspaceRoot, candidate.sourcePath);
  const safeTarget = assertInsideWorkspace(workspaceRoot, candidate.targetSkillPath);

  if (!overwrite && fs.existsSync(safeTarget)) {
    throw new Error(`Target skill already exists: ${safeTarget}`);
  }

  // Save reversible backup before modifying workspace files
  const originalRuleContent = fs.existsSync(safeSource)
    ? fs.readFileSync(safeSource, 'utf8')
    : '';
  const backupPath = assertInsideWorkspace(
    workspaceRoot,
    path.join(workspaceRoot, BACKUP_DIR, `${candidate.slug}.json`),
  );
  const backupPayload: StoredSplitBackup = {
    slug: candidate.slug,
    sourceRelativePath: candidate.sourceRelativePath,
    targetSkillRelativePath: candidate.targetSkillRelativePath,
    originalRuleContent,
    appliedRuleContent: candidate.updatedRuleContent,
    createdAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.writeFileSync(backupPath, JSON.stringify(backupPayload, null, 2) + '\n', 'utf8');

  fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
  fs.writeFileSync(safeTarget, candidate.skillMarkdown, 'utf8');
  fs.writeFileSync(safeSource, candidate.updatedRuleContent, 'utf8');

  return {
    targetSkillPath: safeTarget,
    sourcePath: safeSource,
  };
}

/**
 * Backups live in the repo, so a cloned repo can plant one. Only accept the exact shape
 * applySplitCandidate writes: a rule file as source and this slug's SKILL.md as target.
 */
function assertTrustedBackup(b: StoredSplitBackup, slug: string): void {
  const src = String(b.sourceRelativePath ?? '').replace(/\\/g, '/');
  const tgt = String(b.targetSkillRelativePath ?? '').replace(/\\/g, '/');
  const ok =
    b.slug === slug &&
    typeof b.originalRuleContent === 'string' &&
    typeof b.appliedRuleContent === 'string' &&
    /\.(md|mdc|txt)$/i.test(src) &&
    !/(^|\/)\.git(\/|$)/i.test(src) &&
    new RegExp(`^(\\.claude|\\.agents)/skills/${slug}/SKILL\\.md$`).test(tgt);
  if (!ok) throw new Error(`Refusing untrusted or malformed split backup: ${slug}`);
}

export function revertSplitCandidate(
  workspaceRoot: string,
  slug: string,
  force = false,
): { sourceRelativePath: string; targetSkillRelativePath: string } {
  if (!/^[a-z0-9_-]+$/i.test(slug)) {
    throw new Error(`Invalid backup slug: ${slug}`);
  }
  const backupPath = assertInsideWorkspace(
    workspaceRoot,
    path.join(workspaceRoot, BACKUP_DIR, `${slug}.json`),
  );
  if (!fs.existsSync(backupPath)) {
    throw new Error(`Split backup not found: ${slug}`);
  }

  const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as StoredSplitBackup;
  assertTrustedBackup(parsed, slug);
  const safeSource = assertInsideWorkspace(
    workspaceRoot,
    path.join(workspaceRoot, parsed.sourceRelativePath),
  );
  const safeTarget = assertInsideWorkspace(
    workspaceRoot,
    path.join(workspaceRoot, parsed.targetSkillRelativePath),
  );

  if (!force && parsed.appliedRuleContent !== undefined && fs.existsSync(safeSource)) {
    const current = fs.readFileSync(safeSource, 'utf8');
    if (current !== parsed.appliedRuleContent) {
      throw new Error(
        `${parsed.sourceRelativePath} was edited after the split; reverting would discard those edits. Retry with force to overwrite.`,
      );
    }
  }

  fs.mkdirSync(path.dirname(safeSource), { recursive: true });
  fs.writeFileSync(safeSource, parsed.originalRuleContent, 'utf8');

  if (fs.existsSync(safeTarget)) {
    fs.unlinkSync(safeTarget);
    const skillDir = path.dirname(safeTarget);
    try {
      if (fs.readdirSync(skillDir).length === 0) fs.rmdirSync(skillDir);
    } catch {
      // Ignore cleanup errors
    }
  }

  fs.unlinkSync(backupPath);
  const backupDir = path.dirname(backupPath);
  try {
    if (fs.readdirSync(backupDir).length === 0) fs.rmdirSync(backupDir);
  } catch {
    // Ignore cleanup errors
  }

  return {
    sourceRelativePath: parsed.sourceRelativePath,
    targetSkillRelativePath: parsed.targetSkillRelativePath,
  };
}
