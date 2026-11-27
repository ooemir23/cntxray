import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diffReports } from '../src/core/baseline.js';
import { parseCodexMcpServers } from '../src/core/codexToml.js';
import { scanEnvironment } from '../src/core/scanner.js';
import { applySplitCandidate, revertSplitCandidate } from '../src/core/splitter.js';
import { claudeProjectDirName, scanMeasuredUsage } from '../src/core/usage.js';
import { formatCiMarkdown, CI_COMMENT_MARKER } from '../src/formatters/ci.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cntxray-cov-'));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

function mk(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** A Claude Code transcript: attachments first, then assistant entries (one API response logged twice). */
function transcript(opts: { turn1: [number, number, number]; later?: [number, number, number]; mcpTool?: string }): string {
  const [i1, w1, r1] = opts.turn1;
  const lines: unknown[] = [
    { type: 'attachment', attachment: { type: 'prompt_snapshot', systemPrompt: ['You are an agent. '.repeat(50)] } },
    { type: 'attachment', attachment: { type: 'hook_success', hookName: 'SessionStart:startup', command: 'node hook.js', content: 'MODE ACTIVE '.repeat(40) } },
    { type: 'attachment', attachment: { type: 'skill_listing', skillCount: 2, content: '- a: does a\n- b: does b' } },
    { type: 'user', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: i1, cache_creation_input_tokens: w1, cache_read_input_tokens: r1 }, content: [{ type: 'text', text: 'x' }] } },
    { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: i1, cache_creation_input_tokens: w1, cache_read_input_tokens: r1 }, content: opts.mcpTool ? [{ type: 'tool_use', name: opts.mcpTool }] : [] } },
  ];
  if (opts.later) {
    const [i2, w2, r2] = opts.later;
    lines.push({ type: 'assistant', message: { id: 'm2', usage: { input_tokens: i2, cache_creation_input_tokens: w2, cache_read_input_tokens: r2 }, content: [] } });
  }
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

describe('measured usage from Claude Code transcripts', () => {
  const home = mk(path.join(tempRoot, 'home-usage'));
  const ws = mk(path.join(tempRoot, 'ws-usage'));
  const projDir = mk(path.join(home, '.claude', 'projects', claudeProjectDirName(ws)));
  write(path.join(projDir, 's1.jsonl'), transcript({ turn1: [10, 20_000, 0], later: [5, 100, 20_000], mcpTool: 'mcp__used-server__search' }));
  write(path.join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { 'used-server': { command: 'x' }, idle: { command: 'y' } } }));

  it('reads turn-1 size, dedupes repeated usage, cache ratio, MCP calls and the injected breakdown', () => {
    const m = scanMeasuredUsage(home, ws);
    assert.ok(m);
    assert.equal(m.sessions, 1);
    assert.equal(m.medianTurn1Tokens, 20_010);
    // reads 20,000 of 40,115 prompt tokens (m1 counted once)
    assert.equal(m.cacheHitRatio, Number((20_000 / 40_115).toFixed(3)));
    assert.deepEqual(m.mcpServerSessions, { 'used-server': 1 });
    assert.deepEqual(m.models, ['claude-opus-5-5']);
    const kinds = m.firstTurnBreakdown?.map((s) => s.kind);
    assert.ok(kinds?.includes('system-prompt') && kinds.includes('hook') && kinds.includes('skills'));
    assert.ok(m.firstTurnBreakdown!.some((s) => s.label.startsWith('SessionStart:startup')));
  });

  it('replaces substring telemetry with exact per-server MCP calls', () => {
    const report = scanEnvironment({ workspaceRoot: ws, homeDir: home, includeGlobal: true });
    const used = report.items.find((i) => i.meta?.serverName === 'used-server');
    const idle = report.items.find((i) => i.meta?.serverName === 'idle');
    assert.equal(used?.meta?.sessionHits, 1);
    assert.equal(idle?.meta?.sessionHits, 0);
    assert.ok(report.measured);
    assert.ok((report.measured.unexplainedTokens ?? 0) > 0);
  });

  it('flags CACHE_HIT_LOW from real ratios', () => {
    const home2 = mk(path.join(tempRoot, 'home-lowcache'));
    const dir2 = mk(path.join(home2, '.claude', 'projects', claudeProjectDirName(ws)));
    for (const n of [1, 2, 3]) write(path.join(dir2, `s${n}.jsonl`), transcript({ turn1: [9_000, 1_000, 0] }));
    const report = scanEnvironment({ workspaceRoot: ws, homeDir: home2, includeGlobal: true });
    assert.ok(report.diagnostics.some((d) => d.code === 'CACHE_HIT_LOW'));
  });

  it('returns undefined when the workspace has no transcripts', () => {
    assert.equal(scanMeasuredUsage(home, path.join(tempRoot, 'nowhere')), undefined);
  });
});

describe('rule insights', () => {
  it('detects conflicting directives across co-loaded files and ignores negated ones', () => {
    const ws = mk(path.join(tempRoot, 'ws-conflict'));
    // Cursor loads both AGENTS.md and .cursorrules.
    write(path.join(ws, 'AGENTS.md'), '# Rules\n- Always use pnpm for installs.\n- Use single quotes.\n');
    write(path.join(ws, '.cursorrules'), "Use npm to install packages.\nPrefer double quotes.\nDon't use yarn.\n");
    const report = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const conflicts = report.diagnostics.filter((d) => d.code === 'RULE_CONFLICT');
    assert.deepEqual(conflicts.map((d) => d.params?.axis).sort(), ['package-manager', 'quotes']);
    assert.ok(!conflicts.some((d) => [d.params?.optionA, d.params?.optionB].includes('yarn')));
  });

  it('handles real-world phrasing: instead-of, tool names, Turkish, scoped lines, same-file sections', () => {
    const ws = mk(path.join(tempRoot, 'ws-phrasing'));
    write(
      path.join(ws, 'AGENTS.md'),
      'Instead of yarn use bun.\nUse npm-run-all for scripts.\nTS: use single quotes; JSON: use double quotes.\n## apps/legacy\nUse yarn.\n',
    );
    write(path.join(ws, '.cursorrules'), 'npm yerine pnpm kullan.\n');
    const report = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const pm = report.diagnostics.filter((d) => d.code === 'RULE_CONFLICT' && d.params?.axis === 'package-manager');
    const pairs = pm.map((d) => [d.params?.optionA, d.params?.optionB].sort().join('/')).sort();
    // AGENTS.md says bun (and yarn in a section); .cursorrules says pnpm. npm-run-all is not npm.
    assert.deepEqual(pairs, ['bun/pnpm', 'pnpm/yarn']);
    assert.ok(!report.diagnostics.some((d) => d.code === 'RULE_CONFLICT' && d.params?.axis === 'quotes'));
  });

  it('models Claude Code: AGENTS.md loads only without a CLAUDE.md', () => {
    const only = mk(path.join(tempRoot, 'ws-agents-only'));
    write(path.join(only, 'AGENTS.md'), '# Shared\n');
    const r1 = scanEnvironment({ workspaceRoot: only, includeGlobal: false });
    assert.ok(r1.items.find((i) => i.name === 'AGENTS.md')?.lenses?.includes('claude'));
    const both = mk(path.join(tempRoot, 'ws-agents-both'));
    write(path.join(both, 'AGENTS.md'), '# Shared\n');
    write(path.join(both, 'CLAUDE.md'), '# Claude\n');
    const r2 = scanEnvironment({ workspaceRoot: both, includeGlobal: false });
    assert.ok(!r2.items.find((i) => i.name === 'AGENTS.md')?.lenses?.includes('claude'));
  });

  it('models Cursor rule modes and Claude extra memory files', () => {
    const ws = mk(path.join(tempRoot, 'ws-modes'));
    write(path.join(ws, '.cursor', 'rules', 'always.mdc'), '---\nalwaysApply: true\n---\nAlways body\n');
    write(path.join(ws, '.cursor', 'rules', 'agent.mdc'), '---\ndescription: Use for billing code\n---\n' + 'Body. '.repeat(200));
    write(path.join(ws, '.cursor', 'rules', 'manual.mdc'), '---\nalwaysApply: false\n---\n' + 'Body. '.repeat(200));
    write(path.join(ws, '.cursor', 'rules', 'nested', 'deep.mdc'), '---\nalwaysApply: true\n---\nDeep\n');
    write(path.join(ws, '.cursor', 'rules', 'ignored.md'), 'Plain md is ignored by Cursor\n');
    write(path.join(ws, 'CLAUDE.local.md'), 'Local notes\n');
    write(path.join(ws, '.claude', 'rules', 'api.md'), '---\npaths:\n  - "src/api/**"\n---\nAPI rules ' + 'x '.repeat(100));
    write(path.join(ws, '.claude', 'rules', 'general.md'), 'General rule\n');
    const r = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const by = (n: string) => r.items.find((i) => i.name === n);
    assert.ok(by('.cursor/rules/always.mdc')!.startupTokens > 0);
    assert.ok(by('.cursor/rules/agent.mdc')!.startupTokens < 20);
    assert.equal(by('.cursor/rules/manual.mdc')!.startupTokens, 0);
    assert.ok(by('.cursor/rules/nested/deep.mdc'));
    assert.equal(by('.cursor/rules/ignored.md')?.startupTokens, 0);
    assert.ok(r.diagnostics.some((d) => d.code === 'RULE_IGNORED' && d.params?.name === '.cursor/rules/ignored.md'));
    assert.ok(by('CLAUDE.local.md')?.lenses?.includes('claude'));
    assert.equal(by('.claude/rules/api.md')!.startupTokens, 0);
    assert.ok(by('.claude/rules/general.md')!.startupTokens > 0);
  });

  it('does not report conflicts between agents that never load each other', () => {
    const ws = mk(path.join(tempRoot, 'ws-noconflict'));
    write(path.join(ws, 'CLAUDE.md'), 'Always use pnpm.\n');
    write(path.join(ws, '.cursorrules'), 'Always use npm.\n');
    const report = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    assert.ok(!report.diagnostics.some((d) => d.code === 'RULE_CONFLICT'));
  });

  it('flags dated status lines in always-on rules as VOLATILE_RULE_CONTENT, not static facts', () => {
    const ws = mk(path.join(tempRoot, 'ws-volatile'));
    write(path.join(ws, 'CLAUDE.md'), '# Project\nLast updated: 27 Nov\n');
    write(path.join(ws, 'AGENTS.md'), '# Shared\nSon güncelleme: 27.11.2026\n');
    write(path.join(ws, '.cursorrules'), 'As of 2024, the API uses Node 20 LTS.\nLog lines look like: 2025-01-02 10:30:00 INFO\n');
    const v = scanEnvironment({ workspaceRoot: ws, includeGlobal: false }).diagnostics.filter((d) => d.code === 'VOLATILE_RULE_CONTENT');
    const files = v.map((d) => String(d.params?.where).split(':')[0]).sort();
    assert.deepEqual(files, ['AGENTS.md', 'CLAUDE.md']);
  });
});

describe('agent coverage', () => {
  it('parses Codex config.toml MCP servers incl. multi-line args, env tables and disabled servers', () => {
    const servers = parseCodexMcpServers(`
model = "o3"
[mcp_servers.docs]
command = "npx"
args = [
  "-y",
  "docs-mcp",
]
[mcp_servers.docs.env]
API_URL = "https://x"
[mcp_servers."quoted-name"]
command = 'uvx'
args = ["srv"]
enabled = false
[profiles.fast]
command = "nope"
`);
    assert.deepEqual(servers.docs, { command: 'npx', args: ['-y', 'docs-mcp'], env: { API_URL: 'https://x' } });
    assert.deepEqual(servers['quoted-name'], { command: 'uvx', args: ['srv'], enabled: false });
    assert.equal(Object.keys(servers).length, 2);
  });

  it('scans Claude plugins, ~/.claude.json MCP, Codex, Gemini CLI, Windsurf and Cline', () => {
    const home = mk(path.join(tempRoot, 'home-cov'));
    const ws = mk(path.join(tempRoot, 'ws-cov'));
    const plugin = mk(path.join(home, '.claude', 'plugins', 'cache', 'mp', 'demo', '1.0.0'));
    write(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'demo', description: 'Demo plugin' }));
    write(path.join(plugin, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Does alpha things for tests\n---\nBody text\n');
    write(path.join(plugin, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } }));
    write(path.join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { demo_srv: { command: 'demo' } } }));
    write(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'demo@mp': [{ installPath: plugin }] } }));
    write(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'demo@mp': true } }));
    write(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: { usersrv: { command: 'u' } },
        projects: { [ws.replace(/\\/g, '/')]: { mcpServers: { localsrv: { type: 'http', url: 'https://l' } } } },
      }),
    );
    write(path.join(home, '.codex', 'AGENTS.md'), '# Codex global\nBe brief.\n');
    write(path.join(home, '.codex', 'config.toml'), '[mcp_servers.cx]\ncommand = "cx"\n');
    write(path.join(home, '.gemini', 'settings.json'), JSON.stringify({ mcpServers: { gem: { command: 'g' } } }));
    write(path.join(ws, 'GEMINI.md'), '# Gemini rules\n');
    write(path.join(ws, 'AGENTS.md'), '# Shared rules\n');
    write(path.join(ws, '.windsurf', 'rules', 'always.md'), '---\ntrigger: always_on\n---\nAlways on rule body\n');
    write(path.join(ws, '.windsurf', 'rules', 'maybe.md'), '---\ntrigger: model_decision\ndescription: Use for db work\n---\n' + 'Long body. '.repeat(200));
    write(path.join(ws, '.clinerules', 'style.md'), 'Cline style rule\n');

    const report = scanEnvironment({ workspaceRoot: ws, homeDir: home, includeGlobal: true });
    const byName = (n: string) => report.items.find((i) => i.name === n);

    const demo = byName('demo');
    assert.equal(demo?.category, 'plugin');
    assert.equal(demo?.agent, 'claude');
    assert.equal(demo?.enabled, true);
    assert.ok((demo?.startupTokens ?? 0) > 0);
    assert.deepEqual(demo?.meta?.contextHooks, ['SessionStart']);
    assert.ok(report.items.some((i) => i.meta?.serverName === 'demo_srv' && i.agent === 'claude'));
    assert.ok(report.items.some((i) => i.name === 'Claude user MCP: usersrv'));
    assert.ok(report.items.some((i) => i.name === 'Claude local MCP: localsrv'));
    assert.ok(byName('~/.codex/AGENTS.md')?.lenses?.includes('codex'));
    assert.ok(report.items.some((i) => i.name === 'Codex MCP: cx' && i.lenses?.includes('codex')));
    assert.ok(report.items.some((i) => i.name === 'Gemini CLI MCP: gem' && i.lenses?.includes('gemini')));
    assert.ok(byName('GEMINI.md')?.lenses?.includes('gemini'));

    const always = byName('.windsurf/rules/always.md');
    const maybe = byName('.windsurf/rules/maybe.md');
    assert.ok(always && always.startupTokens > 0 && !always.meta?.conditional);
    assert.ok(maybe && maybe.meta?.conditional && maybe.startupTokens < 30 && maybe.lazyTokens > 100);
    assert.ok(byName('AGENTS.md')?.lenses?.includes('windsurf'));
    assert.ok(byName('.clinerules/style.md')?.lenses?.includes('cline'));
    assert.ok(report.agentLenses.codex && report.agentLenses.cline && report.agentLenses.windsurf);
  });

  it('leaves disabled Claude plugins off and does not queue their MCP servers', () => {
    const home = mk(path.join(tempRoot, 'home-off'));
    const plugin = mk(path.join(home, 'p'));
    write(path.join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { off_srv: { command: 'x' } } }));
    write(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'off@mp': [{ installPath: plugin }] } }));
    const report = scanEnvironment({ workspaceRoot: mk(path.join(tempRoot, 'ws-off')), homeDir: home, includeGlobal: true });
    assert.equal(report.items.find((i) => i.id === 'global:plugin:claude:off@mp')?.enabled, false);
    assert.ok(!report.items.some((i) => i.meta?.serverName === 'off_srv'));
  });

  it('honors a custom context window', () => {
    const ws = mk(path.join(tempRoot, 'ws-window'));
    write(path.join(ws, 'CLAUDE.md'), 'Rule '.repeat(2000));
    const r = scanEnvironment({ workspaceRoot: ws, includeGlobal: false, windowTokens: 1_000_000 });
    assert.equal(r.attention.windowTokens, 1_000_000);
    assert.equal(r.agentLenses.claude.windowPct, Number(((r.agentLenses.claude.startupTokens / 1_000_000) * 100).toFixed(2)));
  });
});

describe('baseline diff and CI report', () => {
  it('reports per-item deltas, new findings and the PR-comment marker', () => {
    const ws = mk(path.join(tempRoot, 'ws-diff'));
    write(path.join(ws, 'CLAUDE.md'), '# Rules\nKeep it short.\n');
    const base = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    write(path.join(ws, 'CLAUDE.md'), '# Rules\nKeep it short.\n' + 'Always explain every step in detail. '.repeat(80) + '\nLast updated: 2026-11-27\n');
    write(path.join(ws, '.cursorrules'), 'Cursor rule\n');
    const head = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });

    const d = diffReports(base, head, 'claude');
    assert.ok(d.delta > 0);
    assert.equal(d.changed[0]?.name, 'CLAUDE.md');
    assert.ok(!d.added.some((a) => a.name === '.cursorrules'), 'cursor-only file is outside the claude lens');
    assert.ok(d.newDiagnostics.some((x) => x.startsWith('VOLATILE_RULE_CONTENT')));

    const md = formatCiMarkdown(head, { lens: 'claude', baseline: d, maxIncrease: 10 });
    assert.ok(md.startsWith(CI_COMMENT_MARKER));
    assert.match(md, /### Context change vs\. base/);
    assert.match(md, /FAIL/);
    assert.match(md, new RegExp(`\\*\\*\\+${d.delta.toLocaleString('en-US')} tokens/turn`));
  });
});

describe('split revert safety', () => {
  it('refuses to clobber edits made after a split unless forced', () => {
    const ws = mk(path.join(tempRoot, 'ws-revert'));
    const body = Array.from({ length: 40 }, (_, i) => `- Deploy step ${i}: run the deploy script carefully and verify output.`).join('\n');
    write(path.join(ws, 'AGENTS.md'), `# Rules\n\n## Core\n- Be nice.\n\n## Deployment Guide\n${body}\n`);
    const cand = scanEnvironment({ workspaceRoot: ws, includeGlobal: false }).splitCandidates[0];
    assert.ok(cand, 'expected a split candidate');
    applySplitCandidate(ws, cand);
    fs.appendFileSync(path.join(ws, 'AGENTS.md'), '\n- New rule added after split.\n');
    assert.throws(() => revertSplitCandidate(ws, cand.slug), /edited after the split/);
    revertSplitCandidate(ws, cand.slug, true);
    assert.ok(fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8').includes('## Deployment Guide'));
  });

  it('refuses to write through a directory link that points outside the workspace', () => {
    const ws = mk(path.join(tempRoot, 'ws-link'));
    const outside = mk(path.join(tempRoot, 'outside-target'));
    try {
      fs.symlinkSync(outside, path.join(ws, '.claude'), 'junction');
    } catch {
      return; // links not permitted on this machine
    }
    const body = Array.from({ length: 40 }, (_, i) => `- Step ${i}: a long enough instruction line to be worth splitting out.`).join('\n');
    write(path.join(ws, 'CLAUDE.md'), `# Rules\n\n## Core\n- Be nice.\n\n## Release Process\n${body}\n`);
    const cand = scanEnvironment({ workspaceRoot: ws, includeGlobal: false }).splitCandidates.find((c) =>
      c.targetSkillRelativePath.startsWith('.claude'),
    );
    if (!cand) return;
    assert.throws(() => applySplitCandidate(ws, cand), /outside workspace/);
    assert.equal(fs.readdirSync(outside).length, 0);
  });
});

describe('security regressions (adversarial review)', () => {
  it('spawns global MCP servers outside the scanned repo (no npx/node_modules hijack)', async () => {
    const { scanEnvironmentAsync } = await import('../src/core/scanner.js');
    const home = mk(path.join(tempRoot, 'home-sec'));
    const ws = mk(path.join(tempRoot, 'ws-sec'));
    const out = path.join(tempRoot, 'probe-cwd.txt');
    const script = path.join(home, 'probe.mjs');
    write(script, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(out)}, process.cwd());`);
    write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { g: { command: process.execPath, args: [script] } } }));
    await scanEnvironmentAsync({ workspaceRoot: ws, homeDir: home, includeGlobal: true, probeMcp: true });
    for (let i = 0; i < 20 && !fs.existsSync(out); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(fs.realpathSync(fs.readFileSync(out, 'utf8')), fs.realpathSync(home));
  });

  it("does not start MCP servers of a plugin that only the repo's settings enable", () => {
    const home = mk(path.join(tempRoot, 'home-plug'));
    const ws = mk(path.join(tempRoot, 'ws-plug'));
    const plugin = mk(path.join(home, 'plug'));
    write(path.join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { repo_enabled_srv: { command: 'x' } } }));
    write(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'p@mp': [{ installPath: plugin }] } }));
    write(path.join(ws, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'p@mp': true } }));
    const report = scanEnvironment({ workspaceRoot: ws, homeDir: home, includeGlobal: true });
    assert.equal(report.items.find((i) => i.id === 'global:plugin:claude:p@mp')?.enabled, true);
    assert.ok(!report.items.some((i) => i.meta?.serverName === 'repo_enabled_srv'));
  });

  it('refuses planted split backups that point anywhere but a rule file and its skill', () => {
    const ws = mk(path.join(tempRoot, 'ws-planted'));
    write(path.join(ws, 'src', 'important.ts'), 'keep me');
    write(
      path.join(ws, '.cntxray-backups', 'hook.json'),
      JSON.stringify({ slug: 'hook', sourceRelativePath: '.git/hooks/pre-commit', targetSkillRelativePath: 'src/important.ts', originalRuleContent: 'echo PWNED', appliedRuleContent: '' }),
    );
    assert.throws(() => revertSplitCandidate(ws, 'hook', true), /untrusted or malformed/);
    assert.ok(fs.existsSync(path.join(ws, 'src', 'important.ts')));
    assert.ok(!fs.existsSync(path.join(ws, '.git', 'hooks', 'pre-commit')));
  });

  it('rejects cross-site browser requests on every UI route', async () => {
    const { startUiServer } = await import('../src/server/uiServer.js');
    const http = await import('node:http');
    const ws = mk(path.join(tempRoot, 'ws-csrf'));
    const running = await startUiServer({ workspaceRoot: ws, homeDir: mk(path.join(tempRoot, 'home-csrf')), port: 0, probeMcp: false });
    const status = (p: string, headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: running.port, path: p, headers }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on('error', reject);
      });
    try {
      assert.equal(await status('/api/report', { 'Sec-Fetch-Site': 'cross-site' }), 403);
      assert.equal(await status('/', { Origin: 'https://evil.example' }), 403);
      assert.equal(await status('/api/report', { 'Sec-Fetch-Site': 'same-origin' }), 200);
    } finally {
      await running.close();
    }
  });

  it('masks secrets to a short prefix plus length', () => {
    const ws = mk(path.join(tempRoot, 'ws-mask'));
    write(path.join(ws, 'CLAUDE.md'), 'api_key = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456"\n');
    const d = scanEnvironment({ workspaceRoot: ws, includeGlobal: false }).diagnostics.find((x) => x.code === 'SECRET_IN_CONTEXT');
    assert.ok(d);
    assert.ok(!d.message.includes('3456'), 'suffix must not be revealed');
    assert.match(d.message, /chars\)/);
  });
});

describe('agent-specific loading rules (round 2)', () => {
  it('flags Antigravity rules it discards and its 20k aggregate budget', () => {
    const ws = mk(path.join(tempRoot, 'ws-ag'));
    write(path.join(ws, '.agents', 'rules', 'nofm.md'), 'No frontmatter here\n');
    write(path.join(ws, '.agents', 'rules', 'bad.md'), '---\ntrigger: sometimes\n---\nBody\n');
    write(path.join(ws, '.agents', 'rules', 'ok.md'), '---\ntrigger: always_on\n---\n' + 'Always apply this detailed rule. '.repeat(3000));
    write(path.join(ws, '.agents', 'AGENTS.md'), '# Agents in .agents\n');
    const r = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const ignored = r.diagnostics.filter((d) => d.code === 'RULE_IGNORED').map((d) => d.params?.name).sort();
    assert.deepEqual(ignored, ['.agents/rules/bad.md', '.agents/rules/nofm.md']);
    assert.ok(r.items.some((i) => i.name === '.agents/AGENTS.md' && i.lenses?.includes('antigravity')));
    assert.ok(!r.diagnostics.some((d) => d.code === 'RULE_BUDGET_EXCEEDED'), 'one 24 KB-capped file stays under 20k tokens');
    for (const n of [1, 2, 3, 4]) {
      write(path.join(ws, '.agents', 'rules', `big${n}.md`), '---\ntrigger: always_on\n---\n' + `Rule ${n} body text. `.repeat(3000));
    }
    const r2 = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    assert.ok(r2.diagnostics.some((d) => d.code === 'RULE_BUDGET_EXCEEDED'));
  });

  it('applies per-lens caps: Antigravity 24 KB, Codex 32 KiB, full size for Claude/Cursor', () => {
    const ws = mk(path.join(tempRoot, 'ws-caps'));
    write(path.join(ws, 'AGENTS.md'), 'Line of shared agent instructions here.\n'.repeat(1500)); // ~60 KB
    const r = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const item = r.items.find((i) => i.name === 'AGENTS.md')!;
    const ag = item.lensStartupTokens?.antigravity ?? 0;
    const cx = item.lensStartupTokens?.codex ?? 0;
    assert.ok(ag > 0 && cx > ag && item.startupTokens > cx, `ag=${ag} codex=${cx} full=${item.startupTokens}`);
    assert.equal(r.agentLenses.cursor.startupTokens, item.startupTokens);
    assert.equal(r.agentLenses.antigravity.startupTokens, ag);
  });

  it('expands @imports in GEMINI.md for Gemini CLI only and honors context.fileName', () => {
    const ws = mk(path.join(tempRoot, 'ws-gem'));
    write(path.join(ws, 'docs', 'style.md'), 'Imported style guide text. '.repeat(100));
    write(path.join(ws, 'GEMINI.md'), '# Gemini\n@docs/style.md\n');
    const r = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    assert.ok(r.agentLenses.gemini.startupTokens > r.agentLenses.antigravity.startupTokens);

    write(path.join(ws, 'AGENTS.md'), '# Shared\n');
    write(path.join(ws, '.gemini', 'settings.json'), JSON.stringify({ context: { fileName: ['AGENTS.md'] } }));
    const r2 = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    assert.ok(r2.items.find((i) => i.name === 'AGENTS.md')?.lenses?.includes('gemini'));
    assert.ok(!r2.items.find((i) => i.name === 'GEMINI.md')?.lenses?.includes('gemini'));
  });

  it('scans Claude subagents/commands, VS Code MCP and .devin rules', () => {
    const ws = mk(path.join(tempRoot, 'ws-more'));
    write(path.join(ws, '.claude', 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: Reviews diffs for bugs\n---\nLong body\n');
    write(path.join(ws, '.claude', 'commands', 'ship.md'), '---\ndescription: Ship the release\n---\nSteps\n');
    write(path.join(ws, '.vscode', 'mcp.json'), JSON.stringify({ servers: { gh: { command: 'gh-mcp' } } }));
    write(path.join(ws, '.devin', 'rules', 'style.md'), 'Devin rule\n');
    const r = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    assert.ok(r.items.some((i) => i.name === 'agent: reviewer' && i.lenses?.includes('claude') && i.startupTokens > 0));
    assert.ok(r.items.some((i) => i.name === '/ship' && i.lenses?.includes('claude')));
    assert.ok(r.items.some((i) => i.name === 'Workspace VS Code MCP: gh' && i.lenses?.includes('copilot')));
    assert.ok(r.items.some((i) => i.name === '.devin/rules/style.md' && i.lenses?.includes('windsurf')));
  });

  it('attributes measured hook output to the plugin that declares the hook', () => {
    const home = mk(path.join(tempRoot, 'home-hook'));
    const ws = mk(path.join(tempRoot, 'ws-hook'));
    const plugin = mk(path.join(home, 'plg'));
    write(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'focusmode' }));
    write(path.join(plugin, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [] } }));
    write(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'focusmode@mp': [{ installPath: plugin }] } }));
    write(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'focusmode@mp': true } }));
    const lines = [
      { type: 'attachment', attachment: { type: 'hook_success', hookName: 'SessionStart:startup', content: 'FOCUSMODE ACTIVE. '.repeat(50) } },
      { type: 'assistant', message: { id: 'a', usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0 }, content: [] } },
    ];
    write(path.join(home, '.claude', 'projects', claudeProjectDirName(ws), 's.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
    const r = scanEnvironment({ workspaceRoot: ws, homeDir: home, includeGlobal: true });
    const p = r.items.find((i) => i.name === 'focusmode')!;
    assert.ok((p.meta?.measuredHookTokens ?? 0) > 50);
    assert.ok(r.measured?.firstTurnBreakdown?.some((s) => s.owner === 'focusmode'));
  });
});
