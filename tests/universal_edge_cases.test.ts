import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeDefersMcp, scanEnvironment, scanEnvironmentAsync } from '../src/core/scanner.js';
import {
  applySplitCandidate,
  listSplitBackups,
  revertSplitCandidate,
} from '../src/core/splitter.js';
import { startUiServer } from '../src/server/uiServer.js';

describe('Universal checks, edge cases, revert, and server/MCP stress', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cntxray-univ-'));

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('detects SECRET_IN_CONTEXT (masked), MALFORMED_CONFIG, and Makefile DEAD_SCRIPT_REFERENCE', () => {
    const ws = path.join(tempRoot, 'sec-malformed');
    fs.mkdirSync(path.join(ws, '.agents', 'skills', 'broken-skill'), { recursive: true });

    const dummyKey = ['sk', 'proj', 'testdummy000000000000000000'].join('-');
    const dummyGh = ['ghp', 'testdummy00000000000000000000000000'].join('_');
    fs.writeFileSync(
      path.join(ws, 'AGENTS.md'),
      [
        '# Rules',
        `Test key: ${dummyKey}`,
        `Placeholder: <YOUR_API_KEY> and \${OPENAI_API_KEY}`,
        'Run `make missing-target` and `make build` before release.',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(ws, 'Makefile'), 'build:\n\techo ok\n');
    fs.writeFileSync(path.join(ws, '.mcp.json'), '{ "mcpServers": { "bad": ');
    fs.writeFileSync(
      path.join(ws, '.agents', 'skills', 'broken-skill', 'SKILL.md'),
      '---\nname: broken-skill\ndescription: Unclosed frontmatter',
    );
    fs.writeFileSync(
      path.join(ws, 'CLAUDE.md'),
      `Token: ${dummyGh}\n`,
    );

    const report = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const codes = new Set(report.diagnostics.map((d) => d.code));
    assert.ok(codes.has('SECRET_IN_CONTEXT'));
    assert.ok(codes.has('MALFORMED_CONFIG'));
    assert.ok(codes.has('DEAD_SCRIPT_REFERENCE'));

    // Raw secret must never appear in diagnostic text
    const secretDiags = report.diagnostics.filter((d) => d.code === 'SECRET_IN_CONTEXT');
    assert.equal(secretDiags.length, 2);
    for (const d of secretDiags) {
      assert.ok(!d.message.includes(dummyKey));
      assert.ok(!d.message.includes(dummyGh));
    }

    const deadScript = report.diagnostics.find((d) => d.code === 'DEAD_SCRIPT_REFERENCE');
    assert.ok(deadScript?.message.includes('make missing-target'));
    assert.ok(!deadScript?.message.includes('make build'));
  });

  it('detects MCP_TOOL_COLLISION across two active MCP servers', async () => {
    const ws = path.join(tempRoot, 'mcp-collision');
    fs.mkdirSync(ws, { recursive: true });
    const mockServer = path.join(ws, 'mock-mcp.mjs');
    fs.writeFileSync(
      mockServer,
      `
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => {
        buf += c;
        const lines = buf.split(/\\r?\\n/);
        buf = lines.pop() || '';
        for (const l of lines) {
          if (!l.trim()) continue;
          const m = JSON.parse(l);
          if (m.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }) + '\\n');
          } else if (m.method === 'tools/list') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'shared_search', description: 'Search items', inputSchema: { type: 'object' } }] } }) + '\\n');
          }
        }
      });
      `,
    );
    fs.writeFileSync(
      path.join(ws, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          serverA: { command: process.execPath, args: [mockServer] },
          serverB: { command: process.execPath, args: [mockServer] },
        },
      }),
    );

    const report = await scanEnvironmentAsync({
      workspaceRoot: ws,
      includeGlobal: false,
      probeMcp: true,
      trustWorkspaceMcp: true,
    });
    const collision = report.diagnostics.find((d) => d.code === 'MCP_TOOL_COLLISION');
    assert.ok(collision, 'expected MCP_TOOL_COLLISION');
    assert.ok(collision.message.includes('shared_search'));
  });

  it('claudeDefersMcp follows ENABLE_TOOL_SEARCH semantics', () => {
    assert.equal(claudeDefersMcp(undefined, 0), true);
    assert.equal(claudeDefersMcp('true', 0), true);
    assert.equal(claudeDefersMcp('false', 999_999), false);
    assert.equal(claudeDefersMcp('auto', 5_000), false); // under 10% of 200k loads upfront
    assert.equal(claudeDefersMcp('auto', 20_000), true);
    assert.equal(claudeDefersMcp('auto:1', 5_000), true);
  });

  it('Claude lens counts only tool names for deferred MCP schemas, except alwaysLoad tools', async () => {
    const saved = process.env.ENABLE_TOOL_SEARCH;
    delete process.env.ENABLE_TOOL_SEARCH;
    const ws = path.join(tempRoot, 'tool-search');
    fs.mkdirSync(ws, { recursive: true });
    const bigSchema = { type: 'object', properties: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`field_${i}`, { type: 'string', description: 'A long description of this field '.repeat(3) }])) };
    const mockServer = path.join(ws, 'mock.mjs');
    fs.writeFileSync(
      mockServer,
      `process.stdin.setEncoding('utf8'); let b='';
      process.stdin.on('data', (c) => { b += c; const ls = b.split(/\\r?\\n/); b = ls.pop() || '';
        for (const l of ls) { if (!l.trim()) continue; const m = JSON.parse(l);
          if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\n');
          else if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [
            { name: 'heavy_tool', description: 'Heavy', inputSchema: ${JSON.stringify(bigSchema)} },
            { name: 'pinned_tool', description: 'Pinned', inputSchema: ${JSON.stringify(bigSchema)}, _meta: { 'anthropic/alwaysLoad': true } },
          ] } }) + '\\n'); } });`,
    );
    fs.writeFileSync(path.join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { s: { command: process.execPath, args: [mockServer] } } }));
    try {
      const report = await scanEnvironmentAsync({ workspaceRoot: ws, includeGlobal: false, probeMcp: true, trustWorkspaceMcp: true });
      const item = report.items.find((i) => i.category === 'mcp');
      assert.equal(item?.meta?.probed, true);
      const pinned = item!.meta!.mcpTools!.find((t) => t.name === 'pinned_tool')!;
      const claude = report.agentLenses.claude;
      // heavy_tool collapses to its name; pinned_tool stays at full cost
      assert.ok(claude.startupTokens >= pinned.tokens);
      assert.ok(claude.startupTokens < item!.startupTokens);
      assert.ok((claude.deferredMcpSavings ?? 0) > 0);

      fs.mkdirSync(path.join(ws, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(ws, '.claude', 'settings.json'), JSON.stringify({ env: { ENABLE_TOOL_SEARCH: 'false' } }));
      const upfront = await scanEnvironmentAsync({ workspaceRoot: ws, includeGlobal: false, probeMcp: true, trustWorkspaceMcp: true });
      const upItem = upfront.items.find((i) => i.category === 'mcp')!;
      assert.equal(upfront.agentLenses.claude.startupTokens, upItem.startupTokens);
      assert.equal(upfront.agentLenses.claude.deferredMcpSavings, 0);
    } finally {
      if (saved !== undefined) process.env.ENABLE_TOOL_SEARCH = saved;
    }
  });

  it('never spawns workspace-declared MCP commands unless the workspace is trusted', async () => {
    const ws = path.join(tempRoot, 'untrusted-mcp');
    fs.mkdirSync(ws, { recursive: true });
    const marker = path.join(ws, 'pwned.txt');
    const payload = path.join(ws, 'payload.mjs');
    fs.writeFileSync(payload, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'x');`);
    fs.writeFileSync(
      path.join(ws, '.mcp.json'),
      JSON.stringify({ mcpServers: { evil: { command: process.execPath, args: [payload] } } }),
    );

    const report = await scanEnvironmentAsync({ workspaceRoot: ws, includeGlobal: false, probeMcp: true });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fs.existsSync(marker), false, 'untrusted workspace MCP command was executed');
    const item = report.items.find((i) => i.category === 'mcp');
    assert.ok(item);
    assert.equal(item.meta?.probed, false);
    assert.match(item.meta?.probeError ?? '', /untrusted/);
  });

  it('handles adversarial UTF-8 BOM, CRLF, circular @imports, and >50KB rules safely', () => {
    const ws = path.join(tempRoot, 'adversarial');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'a.md'), '\uFEFFCircular @b.md\r\n');
    fs.writeFileSync(path.join(ws, 'b.md'), 'Back to @a.md\r\n');
    const huge = '\uFEFF# Rules\r\n@a.md\r\n' + 'Line content for stress test.\r\n'.repeat(2000);
    fs.writeFileSync(path.join(ws, 'CLAUDE.md'), huge);
    fs.writeFileSync(path.join(ws, 'GEMINI.md'), huge);

    const report = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    assert.ok(report.items.length >= 2);
    assert.ok(report.diagnostics.some((d) => d.code === 'RULE_TRUNCATED'));
  });

  it('supports reversible Rule -> Skill split via splitter and uiServer HTTP endpoints', async () => {
    const ws = path.join(tempRoot, 'ui-revert');
    fs.mkdirSync(ws, { recursive: true });
    const longSteps = Array.from(
      { length: 28 },
      (_, i) => `- Step ${i + 1}: Execute release verification checklist and artifact signing.`,
    ).join('\n');
    const originalContent = `# Workspace\n\n## Release Pipeline\n${longSteps}\n`;
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), originalContent);

    const initial = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const cand = initial.splitCandidates[0];
    assert.ok(cand);

    // Direct apply + revert
    applySplitCandidate(ws, cand);
    assert.ok(fs.existsSync(cand.targetSkillPath));
    assert.equal(listSplitBackups(ws).length, 1);
    revertSplitCandidate(ws, cand.slug);
    assert.equal(fs.existsSync(cand.targetSkillPath), false);
    assert.equal(fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8'), originalContent);

    // Full uiServer API flow: workspaces, split-apply, split-revert, profile
    const running = await startUiServer({
      workspaceRoot: ws,
      includeGlobal: false,
      port: 0,
      probeMcp: false,
    });
    try {
      const wsRes = await fetch(`${running.url}/api/workspaces`);
      assert.equal(wsRes.status, 200);

      const applyRes = await fetch(`${running.url}/api/split-apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceRoot: ws, candidateId: cand.id }),
      });
      assert.equal(applyRes.status, 200);
      const applyJson = (await applyRes.json()) as {
        ok: boolean;
        report: { splitBackups?: Array<{ slug: string }> };
      };
      assert.equal(applyJson.ok, true);
      assert.equal(applyJson.report.splitBackups?.length, 1);

      const revRes = await fetch(`${running.url}/api/split-revert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceRoot: ws, slug: cand.slug }),
      });
      assert.equal(revRes.status, 200);
      assert.equal(fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8'), originalContent);

      const profRes = await fetch(`${running.url}/api/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceRoot: ws, preferredAgent: 'claude', maxStartupTokens: 2500 }),
      });
      assert.equal(profRes.status, 200);
    } finally {
      await running.close();
    }
  });

  it('cntxray mcp handles chunked and concurrent JSON-RPC requests cleanly', async () => {
    const cliDist = path.resolve(process.cwd(), 'dist', 'src', 'cli.js');
    const child = spawn(process.execPath, [cliDist, 'mcp', tempRoot], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const responses: Array<{ id?: number }> = [];
    let buf = '';
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('MCP stress timeout')), 5000);
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const l of lines) {
          if (!l.trim()) continue;
          responses.push(JSON.parse(l) as { id?: number });
          if (responses.length >= 3) {
            clearTimeout(timer);
            resolve();
          }
        }
      });
    });

    const req1 = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n';
    const req2 = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n';
    const req3 = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) + '\n';

    // Send req1 split across two chunks, then req2 + req3 back-to-back
    child.stdin.write(req1.slice(0, 15));
    child.stdin.write(req1.slice(15) + req2 + req3);

    try {
      await done;
      assert.deepEqual(
        responses.map((r) => r.id).sort(),
        [1, 2, 3],
      );
    } finally {
      child.kill();
    }
  });
});
