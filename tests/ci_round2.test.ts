import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diffReports } from '../src/core/baseline.js';
import { scanEnvironment } from '../src/core/scanner.js';
import { claudeProjectDirName, scanMeasuredUsage } from '../src/core/usage.js';
import { formatGithubAnnotations } from '../src/formatters/ci.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cntxray-ci2-'));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
const cli = path.resolve(process.cwd(), 'dist', 'src', 'cli.js');

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

describe('CI round 2', () => {
  it('shows a renamed rule file as one row, not a removal plus an addition', () => {
    const ws = path.join(tempRoot, 'rename');
    write(path.join(ws, '.cursor', 'rules', 'old-name.mdc'), '---\nalwaysApply: true\n---\nSame content\n');
    const base = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    fs.renameSync(path.join(ws, '.cursor', 'rules', 'old-name.mdc'), path.join(ws, '.cursor', 'rules', 'new-name.mdc'));
    const head = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const d = diffReports(base, head, 'cursor');
    assert.equal(d.added.length + d.removed.length, 0);
    assert.equal(d.changed.length, 1);
    assert.match(d.changed[0].name, /old-name\.mdc → .*new-name\.mdc/);
    assert.equal(d.delta, 0);
  });

  it('ignores transcripts whose recorded cwd is a different folder (dir-name collisions)', () => {
    const home = path.join(tempRoot, 'home');
    const ws = path.join(tempRoot, 'a b');
    fs.mkdirSync(ws, { recursive: true });
    const line = (cwd: string) =>
      JSON.stringify({ type: 'assistant', cwd, message: { id: 'x', usage: { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 0 }, content: [] } });
    write(path.join(home, '.claude', 'projects', claudeProjectDirName(ws), 'other.jsonl'), line(path.join(tempRoot, 'a-b')) + '\n');
    assert.equal(scanMeasuredUsage(home, ws), undefined);
    write(path.join(home, '.claude', 'projects', claudeProjectDirName(ws), 'mine.jsonl'), line(ws) + '\n');
    assert.equal(scanMeasuredUsage(home, ws)?.sessions, 1);
  });

  it('prints escaped GitHub annotations with file and line', () => {
    const ws = path.join(tempRoot, 'annot');
    write(path.join(ws, 'AGENTS.md'), 'Always use pnpm.\n');
    write(path.join(ws, '.cursorrules'), '# Rules\nUse npm, always.\n');
    const out = formatGithubAnnotations(scanEnvironment({ workspaceRoot: ws, includeGlobal: false }), 'cursor');
    const line = out.split('\n').find((l) => l.includes('RULE_CONFLICT'));
    assert.ok(line, out);
    assert.match(line, /^::warning file=(AGENTS\.md|\.cursorrules),line=\d+,title=CntXRay RULE_CONFLICT::/);
  });

  it('uses .cntxray.json budgets for the selected lens', () => {
    const ws = path.join(tempRoot, 'budget');
    write(path.join(ws, 'CLAUDE.md'), 'Claude rule text here.\n');
    write(path.join(ws, '.cntxray.json'), JSON.stringify({ budgets: { claude: 1, cursor: 100000 } }));
    const run = (agent: string) => spawnSync(process.execPath, [cli, ws, '--ci', '--no-global', '--no-mcp-probe', '--agent', agent]).status;
    assert.equal(run('claude'), 1);
    assert.equal(run('cursor'), 0);
  });
});
