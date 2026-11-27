import type { ScanReport } from '../types.js';
import { estimateSessionCost, MODEL_PRICING } from '../core/tokenizer.js';
import { localizeDiagnostic, resolveLocale, t } from '../i18n/index.js';

function createPainter(useColor: boolean) {
  const c = (code: string, text: string) =>
    useColor ? `\x1b[${code}m${text}\x1b[0m` : text;
  return {
    bold: (t: string) => c('1', t),
    dim: (t: string) => c('2', t),
    red: (t: string) => c('31', t),
    green: (t: string) => c('32', t),
    yellow: (t: string) => c('33', t),
    blue: (t: string) => c('34', t),
    magenta: (t: string) => c('35', t),
    cyan: (t: string) => c('36', t),
  };
}

function progressBar(score: number, width = 20): string {
  const filled = Math.round((Math.max(0, Math.min(100, score)) / 100) * width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

function padRight(text: string, len: number): string {
  if (text.length >= len) return text.slice(0, len - 1) + '…';
  return text + ' '.repeat(len - text.length);
}

function padLeft(text: string, len: number): string {
  if (text.length >= len) return text;
  return ' '.repeat(len - text.length) + text;
}

export function formatTerminalReport(
  report: ScanReport,
  options: { turns?: number; noColor?: boolean; lang?: string; agentLens?: string } = {},
): string {
  const turns = options.turns ?? 30;
  const lang = resolveLocale(options.lang);
  const lensKey = options.agentLens && report.agentLenses[options.agentLens] ? options.agentLens : 'all';
  const lens = report.agentLenses[lensKey] ?? report.agentLenses.all;
  const useColor =
    !options.noColor &&
    process.env.NO_COLOR === undefined &&
    Boolean(process.stdout.isTTY);
  const p = createPainter(useColor);

  const lines: string[] = [];
  const { summary, stack, items, diagnostics, splitCandidates, attention, telemetry } = report;
  const startupTokens = lens ? lens.startupTokens : summary.activeStartupTokens;

  lines.push('');
  lines.push(`${p.bold(p.cyan('CntXRay'))} ${p.dim('— ' + t(lang, 'cli.subtitle'))}`);
  lines.push(p.dim(`${t(lang, 'cli.workspace')}: ${report.workspaceRoot}`));
  lines.push(
    p.dim(
      `${t(lang, 'cli.stack')}:     ${stack.detected.length > 0 ? stack.detected.join(', ') : t(lang, 'cli.noneDetected')}`,
    ),
  );
  if (lensKey !== 'all') {
    lines.push(p.dim(`${t(lang, 'cli.agentLens')}: ${lensKey}`));
  }
  if (lens?.deferredMcpSavings) {
    lines.push(p.dim(t(lang, 'cli.mcpDeferred', { tokens: lens.deferredMcpSavings.toLocaleString() })));
  }
  lines.push('');

  const scoreColor =
    summary.healthScore >= 85
      ? p.green
      : summary.healthScore >= 65
        ? p.yellow
        : p.red;
  lines.push(
    `${t(lang, 'cli.healthScore')}: ${scoreColor(p.bold(`${summary.healthScore}/100 (${summary.grade})`))}  ${scoreColor(progressBar(summary.healthScore))}`,
  );
  lines.push('');

  lines.push(
    `  ${p.bold(t(lang, 'cli.activeStartupTax') + ':')}  ${p.yellow(startupTokens.toLocaleString())} ${t(lang, 'cli.tokensPerTurn')}  ${p.dim(`(${t(lang, 'cli.activeItems', { count: lens ? lens.activeCount : summary.activeCount })})`)}`,
  );
  lines.push(
    `  ${p.bold(t(lang, 'cli.alreadySaved') + ':')}      ${p.green(summary.disabledSavedTokens.toLocaleString())} ${t(lang, 'cli.tokensPerTurn')}  ${p.dim(`(${t(lang, 'cli.disabledItems', { count: summary.disabledCount })})`)}`,
  );
  lines.push(
    `  ${p.bold(t(lang, 'cli.lazyOnDemand') + ':')}     ${p.cyan(summary.lazyOnDemandTokens.toLocaleString())} tokens       ${p.dim(t(lang, 'cli.lazyNote'))}`,
  );
  lines.push(
    `  ${p.bold(t(lang, 'cli.attentionLoad') + ':')}     ${attention.totalDirectives} ${t(lang, 'ui.directivesUnit')} · ${attention.windowPct200k}% / 200k · ~${attention.estTurnsBeforeCompact}T` +
      (telemetry.sessionsScanned > 0
        ? p.dim(` (${t(lang, 'ui.sessionsScanned', { count: telemetry.sessionsScanned })})`)
        : ''),
  );
  lines.push('');

  lines.push(p.bold(t(lang, 'cli.sessionProjection', { turns }) + ':'));
  for (const model of MODEL_PRICING.slice(0, 4)) {
    const est = estimateSessionCost(startupTokens, turns, model.id);
    lines.push(
      `  ${padRight(model.label, 16)} ${padLeft(est.totalTokens.toLocaleString(), 11)} tokens   ` +
        `uncached ${p.yellow(`$${est.uncachedCostUsd.toFixed(4)}`)}  ` +
        `${p.dim(`(cached ~$${est.cachedCostUsd.toFixed(4)})`)}`,
    );
  }
  lines.push('');

  const activeHogs = items.filter((i) => i.enabled && i.startupTokens > 0).slice(0, 10);
  if (activeHogs.length > 0) {
    lines.push(p.bold(t(lang, 'cli.topConsumers') + ':'));
    lines.push(
      p.dim(
        `  ${padRight(t(lang, 'cli.colItem'), 30)} ${padRight(t(lang, 'cli.colAgent'), 13)} ${padRight(t(lang, 'cli.colScope'), 11)} ${padLeft(t(lang, 'cli.colTokTurn'), 9)} ${padLeft(`${turns}T`, 10)}`,
      ),
    );
    for (const item of activeHogs) {
      const t30 = item.startupTokens * turns;
      const note = item.meta?.estimated ? ' *' : '';
      lines.push(
        `  ${padRight(item.name + note, 30)} ${padRight(item.agent, 13)} ${padRight(item.scope, 11)} ${padLeft(item.startupTokens.toLocaleString(), 9)} ${padLeft(t30.toLocaleString(), 10)}`,
      );
    }
    if (activeHogs.some((i) => i.meta?.estimated)) {
      lines.push(p.dim('  ' + t(lang, 'cli.mcpEstimatedNote')));
    }
    lines.push('');
  }

  const disabledItems = items.filter((i) => !i.enabled && i.startupTokens > 0);
  if (disabledItems.length > 0) {
    lines.push(
      p.bold(t(lang, 'cli.disabledPlugins') + ' ') +
        p.dim(disabledItems.map((d) => `${d.name} (${d.startupTokens})`).join(', ')),
    );
    lines.push('');
  }

  if (diagnostics.length > 0) {
    lines.push(p.bold(t(lang, 'cli.diagnosticsHeader', { count: diagnostics.length }) + ':'));
    for (const rawDiag of diagnostics) {
      const d = localizeDiagnostic(rawDiag, lang);
      const badge =
        d.severity === 'error'
          ? p.red('[ERROR]')
          : d.severity === 'warn'
            ? p.yellow('[WARN] ')
            : p.blue('[INFO] ');
      const savings = d.estimatedSavingsPerTurn
        ? p.green(` (-${d.estimatedSavingsPerTurn.toLocaleString()} tok/turn)`)
        : '';
      lines.push(`  ${badge} ${p.bold(d.title)}${savings}`);
      lines.push(`          ${p.dim(d.message)}`);
      if (d.suggestion) {
        lines.push(`          ${p.cyan('-> ' + d.suggestion)}`);
      }
      if (d.actionHint) {
        lines.push(`          ${p.dim('   ' + d.actionHint)}`);
      }
    }
    lines.push('');
  } else {
    lines.push(p.green(t(lang, 'cli.noDiagnostics')));
    lines.push('');
  }

  if (splitCandidates.length > 0) {
    const totalSplitSavings = splitCandidates.reduce((a, s) => a + s.savedPerTurn, 0);
    lines.push(
      p.bold(
        t(lang, 'cli.splitHeader', {
          count: splitCandidates.length,
          tokens: totalSplitSavings.toLocaleString(),
        }),
      ),
    );
    for (const c of splitCandidates.slice(0, 5)) {
      lines.push(
        `  • ${c.sourceRelativePath} [${c.heading}] -> ${c.targetSkillRelativePath} ${p.green(`(-${c.savedPerTurn} tok/turn)`)}`,
      );
    }
    lines.push(p.dim('  ' + t(lang, 'cli.splitHint')));
    lines.push('');
  }

  return lines.join('\n');
}
