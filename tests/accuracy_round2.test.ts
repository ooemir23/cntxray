import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diagnosticsForLens } from '../src/core/baseline.js';
import { scanEnvironment } from '../src/core/scanner.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cntxray-acc2-'));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
const cli = path.resolve(process.cwd(), 'dist', 'src', 'cli.js');
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

describe('accuracy round 2', () => {
  it('keeps Antigravity-only overload and budget findings out of the Claude lens', () => {
    const ws = path.join(tempRoot, 'ag-only');
    for (const n of [1, 2, 3]) {
      write(path.join(ws, '.agents', 'rules', `on${n}.md`), '---\ntrigger: always_on\n---\n' + 'Always do this. Never skip that. '.repeat(700));
    }
    write(path.join(ws, 'CLAUDE.md'), '# Claude\nBe brief.\n');
    const r = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const claudeCodes = diagnosticsForLens(r, 'claude').map((d) => d.code);
    assert.ok(!claudeCodes.includes('INSTRUCTION_OVERLOAD') && !claudeCodes.includes('RULE_BUDGET_EXCEEDED'), claudeCodes.join(','));
    const agCodes = diagnosticsForLens(r, 'antigravity').map((d) => d.code);
    assert.ok(agCodes.includes('INSTRUCTION_OVERLOAD') && agCodes.includes('RULE_BUDGET_EXCEEDED'), agCodes.join(','));
    assert.equal(run(ws, '--ci', '--no-global', '--no-mcp-probe', '--agent', 'claude').status, 0);
  });

  it('scopes a shared AGENTS.md truncation to the lens whose cap cut it', () => {
    const ws = path.join(tempRoot, 'trunc');
    write(path.join(ws, 'AGENTS.md'), 'Shared instruction line for every agent.\n'.repeat(1200)); // ~49 KB
    const r = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const t = r.diagnostics.find((d) => d.code === 'RULE_TRUNCATED');
    assert.ok(t && t.lenses?.includes('antigravity') && !t.lenses.includes('cursor'), JSON.stringify(t));
    assert.match(t!.title, /antigravity's 24,000-byte cap/);
  });

  it('does not flag a valid Codex config.toml as malformed JSON', () => {
    const home = path.join(tempRoot, 'home-toml');
    write(path.join(home, '.codex', 'config.toml'), '[mcp_servers.x]\ncommand = "x"\n');
    const r = scanEnvironment({ workspaceRoot: path.join(tempRoot, 'ws-toml'), homeDir: home, includeGlobal: true });
    assert.ok(!r.diagnostics.some((d) => d.code === 'MALFORMED_CONFIG'));
  });

  it('rejects --annotations with --ci, and a broken or mistyped .cntxray.json in --ci', () => {
    const ws = path.join(tempRoot, 'cfg');
    write(path.join(ws, 'CLAUDE.md'), 'x\n');
    assert.equal(run(ws, '--ci', '--annotations', '--no-global').status, 2);
    write(path.join(ws, '.cntxray.json'), '{bad json');
    assert.equal(run(ws, '--ci', '--no-global', '--no-mcp-probe').status, 2);
    write(path.join(ws, '.cntxray.json'), JSON.stringify({ budgets: { claud: 5 } }));
    const r = run(ws, '--ci', '--no-global', '--no-mcp-probe');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /budgets\.claud: unknown lens/);
  });

  it('avoids volatile-content false positives and treats Copilot instructions without applyTo as manual', () => {
    const ws = path.join(tempRoot, 'misc');
    write(path.join(ws, 'CLAUDE.md'), 'Use the current branch name in commit messages.\nConfig is updated on every deploy.\nRun session 2: the integration suite.\n');
    write(path.join(ws, '.github', 'instructions', 'notes.instructions.md'), 'Only when asked.\n');
    const r = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    assert.ok(!r.diagnostics.some((d) => d.code === 'VOLATILE_RULE_CONTENT'));
    assert.equal(r.items.find((i) => i.name === '.github/instructions/notes.instructions.md')?.startupTokens, 0);
  });
});
