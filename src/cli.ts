#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { scanEnvironmentAsync } from './core/scanner.js';
import { formatCiMarkdown } from './formatters/ci.js';
import { formatTerminalReport } from './formatters/terminal.js';
import { resolveLocale } from './i18n/index.js';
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
  --agent <lens>                Agent lens (all, antigravity, claude, cursor, copilot)
  --no-mcp-probe                Skip live stdio MCP tools/list introspection
  --trust-workspace             Also spawn MCP servers declared in the workspace (.mcp.json etc.).
                                Off by default: never use on repos you did not write
  --json                        Output raw JSON ScanReport
  --html <file>                 Export standalone offline HTML report
  --ci                          Output CI Markdown summary & exit 1 on errors/budget overflow
  --max-tokens <n>              Startup token budget limit for --ci mode (falls back to .cntxray.json)
  --turns <n>                   Session turns for cost projection (default: 30)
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
  maxTokens?: number;
  turns: number;
  includeGlobal: boolean;
  help: boolean;
  version: boolean;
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
    turns: 30,
    includeGlobal: true,
    help: false,
    version: false,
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
    } else if (a === '--ci') {
      args.ci = true;
    } else if (a === '--no-global') {
      args.includeGlobal = false;
    } else if (a === '--lang' && i + 1 < argv.length) {
      args.lang = resolveLocale(argv[++i]);
    } else if (a === '--agent' && i + 1 < argv.length) {
      args.agentLens = argv[++i].toLowerCase();
    } else if (a === '--port' && i + 1 < argv.length) {
      args.port = Number(argv[++i]) || 4317;
    } else if (a === '--html' && i + 1 < argv.length) {
      args.htmlFile = argv[++i];
    } else if (a === '--max-tokens' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isNaN(n) && n >= 0) args.maxTokens = n;
    } else if (a === '--turns' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isNaN(n) && n > 0) args.turns = n;
    } else if (!a.startsWith('-')) {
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

  const workspaceRoot = path.resolve(opts.targetPath);

  if (opts.mcp) {
    startMcpServer(workspaceRoot, opts.trustWorkspace);
    return;
  }

  if (!fs.existsSync(workspaceRoot)) {
    console.error(`Error: Target path does not exist: ${workspaceRoot}`);
    process.exitCode = 1;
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
  });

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
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (opts.ci) {
    const maxTokens = opts.maxTokens ?? report.profile?.maxStartupTokens;
    console.log(
      formatCiMarkdown(report, { maxTokens, turns: opts.turns }),
    );
    const hasErrors = report.diagnostics.some((d) => d.severity === 'error');
    const budgetExceeded =
      maxTokens !== undefined && report.summary.activeStartupTokens > maxTokens;
    if (hasErrors || budgetExceeded) {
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
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
