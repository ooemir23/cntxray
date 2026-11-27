import fs from 'node:fs';
import path from 'node:path';
import { diagnosticsForLens, type BaselineDiff } from '../core/baseline.js';
import type { ScanReport } from '../types.js';

/** Hidden marker so the GitHub Action can find and update its own PR comment. */
export const CI_COMMENT_MARKER = '<!-- cntxray-report -->';

const signed = (n: number) => `${n > 0 ? '+' : ''}${n.toLocaleString('en-US')}`;
const num = (n: number) => n.toLocaleString('en-US');
/**
 * Escapes repo-controlled text for a Markdown table cell in a bot comment: table pipes, newlines,
 * and HTML / @mentions / links, so a PR cannot make the bot ping people or render images.
 */
const cell = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@/g, '&#64;')
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
/** Inline code that survives backticks inside the text. */
const code = (s: string) => (s.includes('`') ? `\`\` ${s} \`\`` : `\`${s}\``);

// GitHub workflow-command escaping (docs: "workflow commands for GitHub Actions").
const ghData = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const ghProp = (s: string) => ghData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/**
 * One `::error` / `::warning` / `::notice` line per finding, so GitHub annotates the
 * offending rule file (and line, when known) directly in the PR diff.
 */
export function formatGithubAnnotations(report: ScanReport, lens = 'all'): string {
  const level = { error: 'error', warn: 'warning', info: 'notice' } as const;
  // GitHub resolves annotation paths from the repository root, not the scanned subfolder.
  let root = path.resolve(report.workspaceRoot);
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      root = dir;
      break;
    }
    if (path.dirname(dir) === dir) break;
  }
  return diagnosticsForLens(report, lens)
    .map((d) => {
      const props = [`title=${ghProp(`CntXRay ${d.code}`)}`];
      if (d.filePath) {
        const rel = path.relative(root, d.filePath).split(path.sep).join('/');
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) props.unshift(`file=${ghProp(rel)}`);
        if (d.line && props[0].startsWith('file=')) props.splice(1, 0, `line=${d.line}`);
      }
      return `::${level[d.severity]} ${props.join(',')}::${ghData(`${d.title}. ${d.suggestion ?? ''}`.trim())}`;
    })
    .join('\n');
}

export interface CiOptions {
  maxTokens?: number;
  turns?: number;
  lens?: string;
  baseline?: BaselineDiff;
  maxIncrease?: number;
}

/** Exit decision shared by the CLI and the report header. */
export function ciFailures(
  report: ScanReport,
  o: CiOptions,
): { budgetExceeded: boolean; increaseExceeded: boolean; errors: number } {
  const lens = o.lens && report.agentLenses[o.lens] ? o.lens : 'all';
  const startup = report.agentLenses[lens]?.startupTokens ?? report.summary.activeStartupTokens;
  return {
    budgetExceeded: o.maxTokens !== undefined && startup > o.maxTokens,
    increaseExceeded: o.maxIncrease !== undefined && o.baseline !== undefined && o.baseline.delta > o.maxIncrease,
    // With a baseline, only errors the change introduces block; pre-existing ones are still listed.
    errors: o.baseline
      ? o.baseline.newErrors
      : diagnosticsForLens(report, lens).filter((d) => d.severity === 'error').length,
  };
}

export function formatCiMarkdown(report: ScanReport, options: CiOptions = {}): string {
  const turns = options.turns ?? 30;
  const lens = options.lens && report.agentLenses[options.lens] ? options.lens : 'all';
  const { summary, stack, splitCandidates } = report;
  const diagnostics = diagnosticsForLens(report, lens);
  const startup = report.agentLenses[lens]?.startupTokens ?? summary.activeStartupTokens;
  const { budgetExceeded, increaseExceeded, errors } = ciFailures(report, { ...options, lens });
  const status = budgetExceeded || increaseExceeded || errors > 0 ? 'FAIL' : 'PASS';

  const lines: string[] = [CI_COMMENT_MARKER];
  lines.push(`## CntXRay Context Budget Report — ${status}`);
  lines.push('');
  lines.push(`- **Health Score:** ${summary.healthScore}/100 (${summary.grade})`);
  lines.push(
    `- **Startup Overhead${lens !== 'all' ? ` (${lens})` : ''}:** ${num(startup)} tokens/turn (${num(startup * turns)} tokens / ${turns} turns)`,
  );
  if (options.maxTokens !== undefined) {
    lines.push(`- **Budget Cap:** ${num(options.maxTokens)} tokens/turn (${budgetExceeded ? 'EXCEEDED' : 'within budget'})`);
  }
  if (report.measured) {
    const m = report.measured;
    lines.push(
      `- **Measured (Claude Code, ${m.sessions} sessions):** turn-1 prompt ${num(m.medianTurn1Tokens)} tokens · cache hit ${Math.round(m.cacheHitRatio * 100)}%`,
    );
  }
  lines.push(`- **Detected Stack:** ${stack.detected.length > 0 ? stack.detected.join(', ') : 'none'}`);
  lines.push('');

  const bd = options.baseline;
  if (bd) {
    const pct = bd.before > 0 ? ` (${signed(Math.round((bd.delta / bd.before) * 100))}%)` : '';
    lines.push('### Context change vs. base');
    lines.push(
      `**${signed(bd.delta)} tokens/turn**${pct}: ${num(bd.before)} → ${num(bd.after)}` +
        (options.maxIncrease !== undefined
          ? ` · allowed increase ${num(options.maxIncrease)} (${increaseExceeded ? 'EXCEEDED' : 'ok'})`
          : ''),
    );
    const rows = [...bd.added, ...bd.changed, ...bd.removed].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    if (rows.length > 0) {
      lines.push('');
      lines.push('| Item | Agent | Before | After | Δ |');
      lines.push('| :--- | :--- | ---: | ---: | ---: |');
      for (const r of rows.slice(0, 15)) {
        lines.push(`| ${cell(r.name)} | ${r.agent} | ${num(r.before)} | ${num(r.after)} | ${signed(r.delta)} |`);
      }
      if (rows.length > 15) lines.push(`| … ${rows.length - 15} more | | | | |`);
    }
    if (bd.newDiagnostics.length > 0) {
      lines.push('');
      lines.push(`**New findings:** ${bd.newDiagnostics.map(code).join(', ')}`);
    }
    if (bd.fixedDiagnostics.length > 0) {
      lines.push(`**Fixed:** ${bd.fixedDiagnostics.map(code).join(', ')}`);
    }
    lines.push('');
  }

  if (diagnostics.length > 0) {
    lines.push('### Diagnostics');
    lines.push('| Severity | Code | Issue | Est. Savings |');
    lines.push('| :--- | :--- | :--- | ---: |');
    // PR comments cap at 65,536 chars; keep the table bounded.
    for (const d of diagnostics.slice(0, 40)) {
      const sav = d.estimatedSavingsPerTurn ? `${num(d.estimatedSavingsPerTurn)} tok/turn` : '-';
      lines.push(`| ${d.severity.toUpperCase()} | \`${d.code}\` | ${cell(d.title)} | ${sav} |`);
    }
    if (diagnostics.length > 40) lines.push(`| … | | ${diagnostics.length - 40} more (run cntxray locally) | |`);
    lines.push('');
  }

  if (splitCandidates.length > 0) {
    lines.push('### Rule -> Skill Split Opportunities');
    for (const s of splitCandidates.slice(0, 15)) {
      lines.push(`- ${code(s.sourceRelativePath)} **${cell(s.heading)}** -> ${code(s.targetSkillRelativePath)} (-${s.savedPerTurn} tok/turn)`);
    }
    lines.push('');
  }

  return lines.join('\n');
}
