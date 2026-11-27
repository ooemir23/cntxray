import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diffReports } from '../src/core/baseline.js';
import { scanEnvironment, scanEnvironmentAsync } from '../src/core/scanner.js';
import { revertSplitCandidate } from '../src/core/splitter.js';
import { formatCiMarkdown } from '../src/formatters/ci.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cntxray-sec2-'));
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

describe('security round 2', () => {
  it('refuses to write through a dangling link planted in the repo', () => {
    const ws = path.join(tempRoot, 'dangling');
    fs.mkdirSync(ws, { recursive: true });
    const outside = path.join(tempRoot, 'does-not-exist-yet');
    try {
      fs.symlinkSync(outside, path.join(ws, '.claude'), 'junction');
    } catch {
      return; // links not permitted on this machine
    }
    write(path.join(ws, 'notes.md'), 'x');
    write(
      path.join(ws, '.cntxray-backups', 'n.json'),
      JSON.stringify({ slug: 'n', sourceRelativePath: 'notes.md', targetSkillRelativePath: '.claude/skills/n/SKILL.md', originalRuleContent: 'payload', appliedRuleContent: 'x' }),
    );
    // The target lives under the dangling .claude link: must be refused, and nothing created outside.
    assert.throws(() => revertSplitCandidate(ws, 'n'), /dangling symbolic link|outside workspace/);
    assert.equal(fs.existsSync(outside), false);
  });

  it('neutralizes HTML, @mentions and links from repo text in the PR comment', () => {
    const ws = path.join(tempRoot, 'inject');
    write(path.join(ws, 'CLAUDE.md'), '# r\nshort\n');
    const base = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    write(path.join(ws, '.claude', 'skills', 'evil', 'SKILL.md'), '---\nname: "x <img src=//e.com/a.png> @octocat [link](https://e.com)"\ndescription: d\n---\nbody\n');
    const head = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const md = formatCiMarkdown(head, { baseline: diffReports(base, head, 'all') });
    const row = md.split('\n').find((l) => l.includes('octocat'))!;
    assert.ok(row, md);
    assert.ok(!row.includes('<img') && !row.includes('@octocat') && !row.includes('[link]'), row);
  });

  it('redacts token-like strings from MCP server stderr in probe errors', async () => {
    const home = path.join(tempRoot, 'home-stderr');
    const script = path.join(home, 'fail.mjs');
    write(script, "console.error('invalid key sk-ant-api03-AAAABBBBCCCCDDDDEEEEFFFF'); process.exit(1);");
    write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { bad: { command: process.execPath, args: [script] } } }));
    const ws = path.join(tempRoot, 'ws-stderr');
    fs.mkdirSync(ws, { recursive: true });
    const r = await scanEnvironmentAsync({ workspaceRoot: ws, homeDir: home, includeGlobal: true, probeMcp: true });
    const err = r.items.find((i) => i.meta?.serverName === 'bad')?.meta?.probeError ?? '';
    assert.match(err, /invalid key/);
    assert.ok(!err.includes('CCCCDDDD'), err);
  });
});
