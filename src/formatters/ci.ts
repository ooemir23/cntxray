import type { ScanReport } from '../types.js';

export function formatCiMarkdown(
  report: ScanReport,
  options: { maxTokens?: number; turns?: number } = {},
): string {
  const turns = options.turns ?? 30;
  const { summary, stack, diagnostics, splitCandidates } = report;
  const budgetExceeded =
    options.maxTokens !== undefined && summary.activeStartupTokens > options.maxTokens;
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const status = budgetExceeded || errorCount > 0 ? 'FAIL' : 'PASS';

  const lines: string[] = [];
  lines.push(`## CntXRay Context Budget Report — ${status}`);
  lines.push('');
  lines.push(`- **Health Score:** ${summary.healthScore}/100 (${summary.grade})`);
  lines.push(
    `- **Active Startup Overhead:** ${summary.activeStartupTokens.toLocaleString()} tokens/turn (${(summary.activeStartupTokens * turns).toLocaleString()} tokens / ${turns} turns)`,
  );
  if (options.maxTokens !== undefined) {
    lines.push(
      `- **Budget Cap:** ${options.maxTokens.toLocaleString()} tokens/turn (${budgetExceeded ? 'EXCEEDED' : 'within budget'})`,
    );
  }
  lines.push(
    `- **Detected Stack:** ${stack.detected.length > 0 ? stack.detected.join(', ') : 'none'}`,
  );
  lines.push('');

  if (diagnostics.length > 0) {
    lines.push('### Diagnostics');
    lines.push('| Severity | Code | Issue | Est. Savings |');
    lines.push('| :--- | :--- | :--- | ---: |');
    for (const d of diagnostics) {
      const sav = d.estimatedSavingsPerTurn
        ? `${d.estimatedSavingsPerTurn.toLocaleString()} tok/turn`
        : '-';
      lines.push(`| ${d.severity.toUpperCase()} | \`${d.code}\` | ${d.title} | ${sav} |`);
    }
    lines.push('');
  }

  if (splitCandidates.length > 0) {
    lines.push('### Rule -> Skill Split Opportunities');
    for (const s of splitCandidates) {
      lines.push(
        `- \`${s.sourceRelativePath}\` **${s.heading}** -> \`${s.targetSkillRelativePath}\` (-${s.savedPerTurn} tok/turn)`,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}
