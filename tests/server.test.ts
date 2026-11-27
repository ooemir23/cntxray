import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startUiServer } from '../src/server/uiServer.js';

describe('uiServer', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cntxray-srv-'));
  const homeDir = path.join(tempRoot, 'home');
  const workspace = path.join(tempRoot, 'ws');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), '# Rules\nKeep code clean.\n');

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('serves dashboard HTML and /api/report JSON on ephemeral localhost port', async () => {
    const running = await startUiServer({
      workspaceRoot: workspace,
      homeDir,
      port: 0,
    });

    try {
      const htmlRes = await fetch(`${running.url}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes('CntXRay'));
      assert.ok(html.includes('cntxray-data'));

      const apiRes = await fetch(`${running.url}/api/report`);
      assert.equal(apiRes.status, 200);
      const json = (await apiRes.json()) as {
        workspaceRoot: string;
        summary: { activeStartupTokens: number; healthScore: number };
      };
      assert.equal(path.resolve(json.workspaceRoot), path.resolve(workspace));
      assert.ok(json.summary.activeStartupTokens > 0);
      assert.ok(json.summary.healthScore >= 0 && json.summary.healthScore <= 100);
    } finally {
      await running.close();
    }
  });

  it('rejects requests with a foreign Host header (DNS rebinding)', async () => {
    const running = await startUiServer({ workspaceRoot: workspace, homeDir, port: 0 });
    // fetch() forbids overriding Host, so use http.request directly.
    const statusFor = (host: string) =>
      new Promise<number>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port: running.port, path: '/api/report', headers: { Host: host } }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          })
          .on('error', reject);
      });
    try {
      assert.equal(await statusFor(`evil.example:${running.port}`), 403);
      assert.equal(await statusFor(`localhost:${running.port}`), 200);
    } finally {
      await running.close();
    }
  });
});
