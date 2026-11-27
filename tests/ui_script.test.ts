import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { scanEnvironment } from '../src/core/scanner.js';
import { renderDashboardHtml } from '../src/server/uiTemplate.js';

/**
 * A DOM stand-in where every property is another stand-in: enough to execute the dashboard
 * script end to end, so runtime errors (TDZ, typos, bad references) fail the build.
 */
function makeStub(): unknown {
  const target = function () {};
  const handler: ProxyHandler<typeof target> = {
    get(_t, prop) {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === Symbol.iterator) return function* () {};
      if (prop === 'length') return 0;
      if (prop === 'then') return undefined; // not a thenable
      return stub;
    },
    apply: () => stub,
    construct: () => stub as object,
    set: () => true,
  };
  const stub: unknown = new Proxy(target, handler);
  return stub;
}

function runDashboard(html: string): { errors: string[] } {
  const json = new Map<string, string>();
  for (const m of html.matchAll(/<script id="([^"]+)" type="application\/json">([\s\S]*?)<\/script>/g)) json.set(m[1], m[2]);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const stub = makeStub() as Record<string, unknown>;
  const errors: string[] = [];
  const document = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'getElementById') {
          return (id: string) => (json.has(id) ? { textContent: json.get(id) } : stub);
        }
        if (prop === 'querySelectorAll') return () => [];
        return stub;
      },
    },
  );
  const sandbox: Record<string, unknown> = {
    document,
    console: { log() {}, warn() {}, error: (...a: unknown[]) => errors.push(a.map(String).join(' ')) },
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: () => 0,
    fetch: () => new Promise(() => {}),
    localStorage: { getItem: () => null, setItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    navigator: { language: 'en' },
    location: { search: '', href: '' },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    getComputedStyle: () => stub,
    ResizeObserver: function () {
      return { observe() {}, disconnect() {} };
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const code of scripts) {
    try {
      vm.runInContext(code, sandbox, { timeout: 5000 });
    } catch (err) {
      errors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    }
  }
  return { errors };
}

describe('dashboard script', () => {
  it('runs without runtime errors on a report with lenses, deferral, overrides and measured data', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cntxray-ui-'));
    try {
      fs.writeFileSync(path.join(ws, 'CLAUDE.md'), '# Rules\nAlways use pnpm.\n');
      fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'Line of shared instructions.\n'.repeat(2000));
      fs.writeFileSync(path.join(ws, '.cursorrules'), 'Use npm.\n');
      const report = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
      report.measured = {
        agent: 'claude',
        sessions: 3,
        medianTurn1Tokens: 42_000,
        cacheHitRatio: 0.91,
        models: ['claude-opus-5-5'],
        mcpServerSessions: {},
        unexplainedTokens: 1200,
        firstTurnBreakdown: [{ kind: 'system-prompt', label: 'Agent system prompt <b>', tokens: 9000 }],
      };
      for (const live of [false, true]) {
        const { errors } = runDashboard(renderDashboardHtml(report, { liveServer: live }));
        assert.deepEqual(errors, [], `liveServer=${live}`);
      }
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
