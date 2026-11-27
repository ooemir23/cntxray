import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentKind, ScanReport } from '../types.js';
import { saveWorkspaceProfile } from '../core/profile.js';
import { scanEnvironmentAsync } from '../core/scanner.js';
import { applySplitCandidate, revertSplitCandidate } from '../core/splitter.js';
import { discoverWorkspaces } from '../core/workspaceDiscovery.js';
import { renderDashboardHtml } from './uiTemplate.js';

export interface UiServerOptions {
  workspaceRoot: string;
  includeGlobal?: boolean;
  homeDir?: string;
  port?: number;
  probeMcp?: boolean;
  /** Spawn workspace-declared MCP servers, but only for the workspace the server was started on. */
  trustWorkspaceMcp?: boolean;
}

export interface RunningUiServer {
  server: http.Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** Same-origin only: another app on a different localhost port must not drive writes. */
function isAllowedLocalOrigin(originHeader: string | undefined, port: number | undefined): boolean {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && Number(u.port) === port;
  } catch {
    return false;
  }
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export async function startUiServer(
  options: UiServerOptions,
): Promise<RunningUiServer> {
  const defaultWorkspace = path.resolve(options.workspaceRoot);
  const defaultIncludeGlobal = options.includeGlobal ?? true;
  const homeDir = options.homeDir;
  const probeMcp = options.probeMcp ?? true;
  // Trust never extends to a workspace picked via request params (CSRF could point it at any folder).
  const trustFor = (ws: string) => options.trustWorkspaceMcp === true && ws === defaultWorkspace;

  const handler = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    // DNS rebinding guard: a rebound attacker domain arrives with its own Host header.
    const port = req.socket.localPort;
    const host = (req.headers.host ?? '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }
    // CSRF guard for every route (GETs scan arbitrary folders): browsers mark cross-site requests,
    // and any Origin header must be this server. Non-browser clients send neither and pass.
    const fetchSite = req.headers['sec-fetch-site'];
    if (
      (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') ||
      !isAllowedLocalOrigin(req.headers.origin, port)
    ) {
      sendJson(res, 403, { error: 'Forbidden cross-site request' });
      return;
    }

    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'GET' && reqUrl.pathname === '/') {
      const report = await scanEnvironmentAsync({
        workspaceRoot: defaultWorkspace,
        includeGlobal: defaultIncludeGlobal,
        homeDir,
        probeMcp,
        trustWorkspaceMcp: trustFor(defaultWorkspace),
      });
      const workspaces = discoverWorkspaces({
        currentWorkspace: defaultWorkspace,
        homeDir,
      });
      const html = renderDashboardHtml(report, { liveServer: true, workspaces });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/workspaces') {
      const wsParam = reqUrl.searchParams.get('workspace');
      const targetWs = wsParam ? path.resolve(wsParam) : defaultWorkspace;
      const workspaces = discoverWorkspaces({
        currentWorkspace: targetWs,
        homeDir,
      });
      sendJson(res, 200, { workspaces });
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/report') {
      const wsParam = reqUrl.searchParams.get('workspace');
      const incParam = reqUrl.searchParams.get('includeGlobal');
      const targetWs = wsParam ? path.resolve(wsParam) : defaultWorkspace;
      if (!fs.existsSync(targetWs)) {
        sendJson(res, 400, { error: `Workspace path does not exist: ${targetWs}` });
        return;
      }
      const includeGlobal =
        incParam === null ? defaultIncludeGlobal : incParam !== 'false';
      const report: ScanReport = await scanEnvironmentAsync({
        workspaceRoot: targetWs,
        includeGlobal,
        homeDir,
        probeMcp,
        trustWorkspaceMcp: trustFor(targetWs),
      });
      sendJson(res, 200, report);
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/split-apply') {
      if (!isAllowedLocalOrigin(req.headers.origin, req.socket.localPort)) {
        sendJson(res, 403, { error: 'Forbidden origin' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const ws =
          typeof body.workspaceRoot === 'string' && body.workspaceRoot
            ? path.resolve(body.workspaceRoot)
            : defaultWorkspace;
        const candidateId =
          typeof body.candidateId === 'string' ? body.candidateId : '';
        if (!candidateId) {
          sendJson(res, 400, { error: 'Missing candidateId' });
          return;
        }
        const currentReport = await scanEnvironmentAsync({
          workspaceRoot: ws,
          includeGlobal: defaultIncludeGlobal,
          homeDir,
          probeMcp: false,
        });
        const candidate = currentReport.splitCandidates.find(
          (c) => c.id === candidateId,
        );
        if (!candidate) {
          sendJson(res, 404, { error: `Split candidate not found: ${candidateId}` });
          return;
        }
        applySplitCandidate(ws, candidate, false);
        const updatedReport = await scanEnvironmentAsync({
          workspaceRoot: ws,
          includeGlobal: defaultIncludeGlobal,
          homeDir,
          probeMcp,
          trustWorkspaceMcp: trustFor(ws),
        });
        sendJson(res, 200, { ok: true, report: updatedReport });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { error: message });
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/split-revert') {
      if (!isAllowedLocalOrigin(req.headers.origin, req.socket.localPort)) {
        sendJson(res, 403, { error: 'Forbidden origin' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const ws =
          typeof body.workspaceRoot === 'string' && body.workspaceRoot
            ? path.resolve(body.workspaceRoot)
            : defaultWorkspace;
        const slug = typeof body.slug === 'string' ? body.slug : '';
        if (!slug) {
          sendJson(res, 400, { error: 'Missing slug' });
          return;
        }
        const reverted = revertSplitCandidate(ws, slug, body.force === true);
        const updatedReport = await scanEnvironmentAsync({
          workspaceRoot: ws,
          includeGlobal: defaultIncludeGlobal,
          homeDir,
          probeMcp,
          trustWorkspaceMcp: trustFor(ws),
        });
        sendJson(res, 200, { ok: true, reverted, report: updatedReport });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { error: message });
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/profile') {
      if (!isAllowedLocalOrigin(req.headers.origin, req.socket.localPort)) {
        sendJson(res, 403, { error: 'Forbidden origin' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const ws =
          typeof body.workspaceRoot === 'string' && body.workspaceRoot
            ? path.resolve(body.workspaceRoot)
            : defaultWorkspace;
        if (!fs.existsSync(ws)) {
          sendJson(res, 400, { error: `Workspace path does not exist: ${ws}` });
          return;
        }
        const profile = saveWorkspaceProfile(ws, {
          preferredAgent:
            typeof body.preferredAgent === 'string'
              ? (body.preferredAgent as AgentKind | 'all')
              : undefined,
          maxStartupTokens:
            typeof body.maxStartupTokens === 'number'
              ? body.maxStartupTokens
              : undefined,
          disabledItemIds: Array.isArray(body.disabledItemIds)
            ? body.disabledItemIds.filter((x): x is string => typeof x === 'string')
            : undefined,
        });
        const updatedReport = await scanEnvironmentAsync({
          workspaceRoot: ws,
          includeGlobal: defaultIncludeGlobal,
          homeDir,
          probeMcp,
          trustWorkspaceMcp: trustFor(ws),
        });
        sendJson(res, 200, { ok: true, profile, report: updatedReport });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { error: message });
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  };

  const listenOnPort = (port: number): Promise<http.Server> =>
    new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        handler(req, res).catch((err) => {
          sendJson(res, 500, {
            error: err instanceof Error ? err.message : 'Internal server error',
          });
        });
      });
      srv.once('error', reject);
      srv.listen(port, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        resolve(srv);
      });
    });

  const desiredPort = options.port ?? 4317;
  let server: http.Server;
  try {
    server = await listenOnPort(desiredPort);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (desiredPort !== 0 && code === 'EADDRINUSE') {
      server = await listenOnPort(0);
    } else {
      throw err;
    }
  }

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : desiredPort;
  const url = `http://127.0.0.1:${actualPort}`;

  return {
    server,
    url,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
