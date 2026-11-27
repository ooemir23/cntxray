#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { diffReports } from './core/baseline.js';
import { scanEnvironmentAsync } from './core/scanner.js';
import type { ScanReport } from './types.js';
import { ciFailures, formatCiMarkdown, formatGithubAnnotations } from './formatters/ci.js';
import { formatTerminalReport } from './formatters/terminal.js';
import { getAvailableLocales, resolveLocale } from './i18n/index.js';
import { LENSES } from './core/lenses.js';
import { validateProfileFile } from './core/profile.js';
import { startMcpServer } from './mcp/mcpServer.js';
import { startUiServer } from './server/uiServer.js';
import { renderDashboardHtml } from './server/uiTemplate.js';

const VERSION = '0.2.0';

function printHelp(): void {
  console.log(`CntXRay v${VERSION} — Multi-Agent AI Context X-Ray & Token Budget Auditor

Usage:
  cntxray [path] [options]       Scan workspace & global agent configs (default: .)
  cntxray ui [path] [options]    Launch interactive Context & Token Inspector Web UI
  cntxray mcp [path]             Start CntXRay as a stdio MCP server

Options:
  --ui                          Launch interactive Web UI
  --port <n>                    UI server port (default: 4317, auto-fallback if busy)
  --no-open                     Do not automatically open the browser in UI mode
  --lang <code>                 Output language (en, tr; default: en)
  --agent <lens>                Agent lens (all, claude, cursor, copilot, codex, gemini, antigravity, windsurf, cline)
  --no-mcp-probe                Skip live stdio MCP tools/list introspection
  --trust-workspace             Also spawn MCP servers declared in the workspace (.mcp.json etc.).
                                Off by default: never use on repos you did not write
  --json                        Output raw JSON ScanReport
  --html <file>                 Export standalone offline HTML report
  --ci                          CI Markdown summary. Exit 1 on new errors/budget overflow, 2 on tool or argument errors
  --max-tokens <n>              Startup token budget for --ci (falls back to .cntxray.json budgets[lens], then maxStartupTokens)
  --annotations                 Print GitHub Actions ::warning/::error lines that annotate the offending rule lines
  --turns <n>                   Session turns for cost projection (default: 30)
  --window <n>                  Context window for % and compaction math (e.g. 200k, 1m; default 200k)
  --baseline <report.json>      Compare against an earlier --json report (e.g. from the PR base branch)
  --max-increase <n>            With --ci and --baseline: fail if startup tokens grow by more than n
  --no-global                   Skip global ~/.gemini, ~/.claude, ~/.cursor configs
  -h, --help                    Show help
  -v, --version                 Show version
`);
}

function openBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {
    // Non-fatal if browser open fails
  }
}

interface ParsedArgs {
  targetPath: string;
  ui: boolean;
  mcp: boolean;
  port: number;
  noOpen: boolean;
  lang: string;
  agentLens: string;
  probeMcp: boolean;
  trustWorkspace: boolean;
  json: boolean;
  htmlFile?: string;
  ci: boolean;
  annotations: boolean;
  maxTokens?: number;
  turns: number;
  window?: number;
  baselineFile?: string;
  maxIncrease?: number;
  includeGlobal: boolean;
  help: boolean;
  version: boolean;
  /** Invalid values are errors (exit 2), never silently ignored: a typo must not disable a CI gate. */
  errors: string[];
}

/** Accepts 200000, 200k or 1m. */
function parseTokenCount(raw: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(raw.trim());
  if (!m) return undefined;
  const mult = m[2].toLowerCase() === 'm' ? 1_000_000 : m[2].toLowerCase() === 'k' ? 1_000 : 1;
  return Math.round(Number(m[1]) * mult);
}

function nonNegative(raw: string, flag: string, errors: string[]): number | undefined {
  const n = Number(raw);
  if (raw.trim() !== '' && Number.isFinite(n) && n >= 0) return n;
  errors.push(`${flag}: expected a non-negative number, got "${raw}"`);
  return undefined;
}

function loadBaseline(file: string): ScanReport {
  const raw = fs.readFileSync(path.resolve(file), 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw) as Partial<ScanReport>;
  if (!parsed || !Array.isArray(parsed.items) || !Array.isArray(parsed.diagnostics) || typeof parsed.agentLenses !== 'object' || !parsed.agentLenses) {
    throw new Error(`Not a CntXRay --json report: ${file}`);
  }
  return parsed as ScanReport;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    targetPath: '.',
    ui: false,
    mcp: false,
    port: 4317,
    noOpen: false,
    lang: 'en',
    agentLens: 'all',
    probeMcp: true,
    trustWorkspace: false,
    json: false,
    ci: false,
    annotations: false,
    turns: 30,
    includeGlobal: true,
    help: false,
    version: false,
    errors: [],
  };

  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      args.help = true;
    } else if (a === '-v' || a === '--version') {
      args.version = true;
    } else if (a === '--ui') {
      args.ui = true;
    } else if (a === '--no-open') {
      args.noOpen = true;
    } else if (a === '--no-mcp-probe') {
      args.probeMcp = false;
    } else if (a === '--trust-workspace') {
      args.trustWorkspace = true;
    } else if (a === '--json') {
      args.json = true;
    } else if (a === '--annotations') {
      args.annotations = true;
    } else if (a === '--ci') {
      args.ci = true;
    } else if (a === '--no-global') {
      args.includeGlobal = false;
    } else if (a === '--lang' && i + 1 < argv.length) {
      const code = argv[++i].toLowerCase();
      if (getAvailableLocales().some((l) => l.code === code)) args.lang = resolveLocale(code);
      else args.errors.push(`--lang: unknown language "${code}" (available: ${getAvailableLocales().map((l) => l.code).join(', ')})`);
    } else if (a === '--agent' && i + 1 < argv.length) {
      const lens = argv[++i].toLowerCase();
      if ((LENSES as readonly string[]).includes(lens)) args.agentLens = lens;
      else args.errors.push(`--agent: unknown lens "${lens}" (use one of: ${LENSES.join(', ')})`);
    } else if (a === '--port' && i + 1 < argv.length) {
      const p = Number(argv[++i]);
      if (Number.isInteger(p) && p >= 0 && p <= 65535) args.port = p;
      else args.errors.push('--port: expected an integer 0-65535');
    } else if (a === '--html' && i + 1 < argv.length) {
      args.htmlFile = argv[++i];
    } else if (a === '--max-tokens' && i + 1 < argv.length) {
      args.maxTokens = nonNegative(argv[++i], '--max-tokens', args.errors);
    } else if (a === '--window' && i + 1 < argv.length) {
      const w = parseTokenCount(argv[++i]);
      if (w !== undefined && w > 0) args.window = w;
      else args.errors.push('--window: expected a token count like 200000, 200k or 1m');
    } else if (a === '--baseline' && i + 1 < argv.length) {
      args.baselineFile = argv[++i];
    } else if (a === '--max-increase' && i + 1 < argv.length) {
      args.maxIncrease = nonNegative(argv[++i], '--max-increase', args.errors);
    } else if (a === '--turns' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) args.turns = n;
      else args.errors.push('--turns: expected a positive number');
    } else if (a.startsWith('-')) {
      args.errors.push(`Unknown or incomplete option: ${a}`);
    } else {
      positionals.push(a);
    }
  }

  if (positionals[0] === 'ui' || positionals[0] === 'serve') {
    args.ui = true;
    if (positionals[1]) args.targetPath = positionals[1];
  } else if (positionals[0] === 'mcp') {
    args.mcp = true;
    if (positionals[1]) args.targetPath = positionals[1];
  } else if (positionals[0]) {
    args.targetPath = positionals[0];
  }

  return args;
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.version) {
    console.log(VERSION);
    return;
  }
  if (opts.annotations && (opts.ci || opts.json)) {
    opts.errors.push('--annotations prints only GitHub annotations; run it separately from --ci/--json');
  }
  if (opts.errors.length > 0) {
    for (const e of opts.errors) console.error(`Error: ${e}`);
    console.error('Run cntxray --help for usage.');
    process.exitCode = 2;
    return;
  }

  const workspaceRoot = path.resolve(opts.targetPath);

  if (opts.mcp) {
    startMcpServer(workspaceRoot, opts.trustWorkspace);
    return;
  }

  if (!fs.existsSync(workspaceRoot)) {
    console.error(`Error: Target path does not exist: ${workspaceRoot}`);
    process.exitCode = 2;
    return;
  }

  if (opts.ui) {
    const running = await startUiServer({
      workspaceRoot,
      includeGlobal: opts.includeGlobal,
      port: opts.port,
      probeMcp: opts.probeMcp,
      trustWorkspaceMcp: opts.trustWorkspace,
    });
    console.log(`CntXRay UI running at ${running.url}`);
    console.log(`Scanning workspace: ${workspaceRoot}`);
    console.log('Press Ctrl+C to stop.');
    if (!opts.noOpen) {
      openBrowser(running.url);
    }
    const shutdown = () => {
      running.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  const report = await scanEnvironmentAsync({
    workspaceRoot,
    includeGlobal: opts.includeGlobal,
    probeMcp: opts.probeMcp,
    trustWorkspaceMcp: opts.trustWorkspace,
    windowTokens: opts.window,
  });
  const baseline = opts.baselineFile
    ? diffReports(loadBaseline(opts.baselineFile), report, opts.agentLens)
    : undefined;

  if (opts.htmlFile) {
    const outPath = path.resolve(opts.htmlFile);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      renderDashboardHtml(report, { liveServer: false }),
      'utf8',
    );
    if (!opts.json && !opts.ci) {
      console.log(`Wrote standalone HTML report to ${outPath}`);
      return;
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (opts.annotations) {
    console.log(formatGithubAnnotations(report, opts.agentLens));
    return;
  }

  if (opts.ci) {
    // A broken or mistyped config must not silently remove the budget gate.
    const profileErrors = validateProfileFile(workspaceRoot, [...LENSES]);
    if (profileErrors.length > 0) {
      for (const e of profileErrors) console.error(`Error: .cntxray.json: ${e}`);
      process.exitCode = 2;
      return;
    }
    const maxTokens = opts.maxTokens ?? report.profile?.budgets?.[opts.agentLens] ?? report.profile?.maxStartupTokens;
    console.log(
      formatCiMarkdown(report, {
        maxTokens,
        turns: opts.turns,
        lens: opts.agentLens,
        baseline,
        maxIncrease: opts.maxIncrease,
      }),
    );
    const f = ciFailures(report, { maxTokens, lens: opts.agentLens, baseline, maxIncrease: opts.maxIncrease });
    if (f.errors > 0 || f.budgetExceeded || f.increaseExceeded) {
      process.exitCode = 1;
    }
    return;
  }

  console.log(
    formatTerminalReport(report, {
      turns: opts.turns,
      lang: opts.lang,
      agentLens: opts.agentLens,
    }),
  );
}

main().catch((err) => {
  // Exit 2 = the tool itself failed, distinct from exit 1 = budget or findings failed.
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 2;
});
