import type { ScanReport } from '../types.js';
import type { InjectedContextSource } from '../types.js';
import { diagnosticsForLens } from '../core/baseline.js';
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

const SOURCE_KEYS: Partial<Record<InjectedContextSource['kind'], string>> = {
  'system-prompt': 'cli.srcSystemPrompt',
  'tool-schemas': 'cli.srcToolSchemas',
  skills: 'cli.srcSkills',
  'deferred-tools': 'cli.srcDeferred',
  agents: 'cli.srcAgents',
  'mcp-instructions': 'cli.srcMcpInstructions',
};

/** Breakdown labels are stored in English; render them in the report language. */
function sourceLabel(s: InjectedContextSource, lang: string): string {
  const key = SOURCE_KEYS[s.kind];
  if (!key) return s.label;
  const n = /\((\d+)/.exec(s.label)?.[1] ?? '?';
  const name = s.label.split(': ').slice(1).join(': ');
  return t(lang, key, { n, name });
}

export function formatTerminalReport(
  report: ScanReport,
  options: { turns?: number; noColor?: boolean; lang?: string; agentLens?: string } = {},
): string {
  const turns = options.turns ?? 30;
  const lang = resolveLocale(options.lang);
  // Number formatting follows the report language, not the OS locale.
  const numLocale = lang === 'tr' ? 'tr-TR' : 'en-US';
  const lensKey = options.agentLens && report.agentLenses[options.agentLens] ? options.agentLens : 'all';
  const lens = report.agentLenses[lensKey] ?? report.agentLenses.all;
  const useColor =
    !options.noColor &&
    process.env.NO_COLOR === undefined &&
    Boolean(process.stdout.isTTY);
  const p = createPainter(useColor);

  const lines: string[] = [];
  const { summary, stack, items, splitCandidates, attention, telemetry } = report;
  const diagnostics = diagnosticsForLens(report, lensKey);
  const lensDisabled = items.filter((i) => !i.enabled && (lensKey === 'all' || Boolean(i.lenses?.includes(lensKey))));
  const lensSaved = lensDisabled.reduce((acc, i) => acc + i.startupTokens, 0);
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
  // Measured data comes from Claude Code transcripts: show it for the Claude and all-agents lenses only.
  if (report.measured && (lensKey === 'all' || lensKey === 'claude')) {
    const m = report.measured;
    lines.push(
      p.dim(
        t(lang, m.unexplainedTokens !== undefined ? 'cli.measured' : 'cli.measuredShort', {
          sessions: m.sessions,
          turn1: m.medianTurn1Tokens.toLocaleString(numLocale),
          cache: Math.round(m.cacheHitRatio * 100),
          harness: (m.unexplainedTokens ?? 0).toLocaleString(numLocale),
        }),
      ),
    );
    if (m.firstTurnBreakdown?.length) {
      lines.push(p.dim(`  ${t(lang, 'cli.firstTurn')}`));
      for (const s of m.firstTurnBreakdown.slice(0, 8)) {
        lines.push(p.dim(`    ${s.tokens.toLocaleString(numLocale).padStart(7)}  ${sourceLabel(s, lang)}`));
      }
    }
  }
  if (lens?.deferredMcpSavings) {
    lines.push(p.dim(t(lang, 'cli.mcpDeferred', { tokens: lens.deferredMcpSavings.toLocaleString(numLocale) })));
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
    `  ${p.bold(t(lang, 'cli.activeStartupTax') + ':')}  ${p.yellow(startupTokens.toLocaleString(numLocale))} ${t(lang, 'cli.tokensPerTurn')}  ${p.dim(`(${t(lang, 'cli.activeItems', { count: lens ? lens.activeCount : summary.activeCount })})`)}`,
  );
  lines.push(
    `  ${p.bold(t(lang, 'cli.alreadySaved') + ':')}      ${p.green(lensSaved.toLocaleString(numLocale))} ${t(lang, 'cli.tokensPerTurn')}  ${p.dim(`(${t(lang, 'cli.disabledItems', { count: lensDisabled.length })})`)}`,
  );
  lines.push(
    `  ${p.bold(t(lang, 'cli.lazyOnDemand') + ':')}     ${p.cyan((lens?.lazyTokens ?? summary.lazyOnDemandTokens).toLocaleString(numLocale))} ${t(lang, 'cli.tokensWord')}       ${p.dim(t(lang, 'cli.lazyNote'))}`,
  );
  lines.push(
    `  ${p.bold(t(lang, 'cli.attentionLoad') + ':')}     ${attention.totalDirectives} ${t(lang, 'ui.directivesUnit')} · ${lens?.windowPct ?? attention.windowPct}% / ${attention.windowTokens >= 1_000_000 ? `${attention.windowTokens / 1_000_000}M` : `${Math.round(attention.windowTokens / 1000)}k`} · ~${attention.estTurnsBeforeCompact}T` +
      (telemetry.sessionsScanned > 0
        ? p.dim(` (${t(lang, 'ui.sessionsScanned', { count: telemetry.sessionsScanned })})`)
        : ''),
  );
  lines.push('');

  const projection = (tokensPerTurn: number, models: typeof MODEL_PRICING) => {
    for (const model of models) {
      const est = estimateSessionCost(tokensPerTurn, turns, model.id);
      lines.push(
        `  ${padRight(model.label, 18)} ${padLeft(est.totalTokens.toLocaleString(numLocale), 11)} ${t(lang, 'cli.tokensWord')}   ` +
          `${t(lang, 'cli.uncached')} ${p.yellow(`$${est.uncachedCostUsd.toFixed(4)}`)}  ` +
          `${p.dim(`(${t(lang, 'cli.cached')} ~$${est.cachedCostUsd.toFixed(4)})`)}`,
      );
    }
  };
  lines.push(p.bold(t(lang, 'cli.sessionProjection', { turns }) + ':'));
  projection(startupTokens, MODEL_PRICING.slice(0, 4));
  // The real fixed cost per turn is the measured turn-1 prompt, not just the user's config.
  if (report.measured && (lensKey === 'all' || lensKey === 'claude')) {
    lines.push(p.bold(t(lang, 'cli.measuredProjection', { turns, tokens: report.measured.medianTurn1Tokens.toLocaleString(numLocale) }) + ':'));
    projection(report.measured.medianTurn1Tokens, MODEL_PRICING.filter((m) => m.id.startsWith('claude-')));
  }
  lines.push('');

  const inLens = (i: (typeof items)[number]) => lensKey === 'all' || Boolean(i.lenses?.includes(lensKey));
  const activeHogs = items.filter((i) => i.enabled && i.startupTokens > 0 && inLens(i)).slice(0, 10);
  if (activeHogs.length > 0) {
    lines.push(p.bold(t(lang, 'cli.topConsumers') + ':'));
    lines.push(
      p.dim(
        `  ${padRight(t(lang, 'cli.colItem'), 30)} ${padRight(t(lang, 'cli.colAgent'), 13)} ${padRight(t(lang, 'cli.colScope'), 11)} ${padLeft(t(lang, 'cli.colTokTurn'), 9)} ${padLeft(`${turns}T`, 10)}`,
      ),
    );
    for (const item of activeHogs) {
      const cost = item.lensStartupTokens?.[lensKey] ?? item.startupTokens;
      const t30 = cost * turns;
      const note = item.meta?.estimated ? ' *' : '';
      lines.push(
        `  ${padRight(item.name + note, 30)} ${padRight(item.agent, 13)} ${padRight(item.scope, 11)} ${padLeft(cost.toLocaleString(numLocale), 9)} ${padLeft(t30.toLocaleString(numLocale), 10)}`,
      );
    }
    if (activeHogs.some((i) => i.meta?.estimated)) {
      lines.push(p.dim('  ' + t(lang, 'cli.mcpEstimatedNote')));
    }
    lines.push('');
  }

  const disabledItems = items.filter((i) => !i.enabled && i.startupTokens > 0 && inLens(i));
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
        ? p.green(` (-${d.estimatedSavingsPerTurn.toLocaleString(numLocale)} tok/turn)`)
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
          tokens: totalSplitSavings.toLocaleString(numLocale),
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
