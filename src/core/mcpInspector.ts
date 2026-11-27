import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { McpToolInfo } from '../types.js';
import { estimateTokens } from './tokenizer.js';

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  disabled?: boolean;
  alwaysLoad?: boolean;
}

export interface McpProbeResult {
  probed: boolean;
  startupTokens: number;
  tools: McpToolInfo[];
  probeError?: string;
}

interface CacheEntry {
  expiresAt: number;
  result: McpProbeResult;
}

const CACHE_TTL_MS = 60_000;
const probeCache = new Map<string, CacheEntry>();

function cacheKey(serverName: string, config: McpServerConfig, cwd: string): string {
  const raw = JSON.stringify({
    serverName,
    cwd,
    command: config.command ?? '',
    args: config.args ?? [],
    env: config.env ?? {},
    url: config.url ?? '',
  });
  return crypto.createHash('sha1').update(raw).digest('hex');
}

/** Server stderr often echoes keys ("invalid key sk-..."); keep only a short prefix of long token-like runs. */
function redactTokens(text: string): string {
  // Separators like / and . are excluded so file paths in error messages stay readable.
  return text.replace(/[A-Za-z0-9_\-+=]{24,}/g, (m) => `${m.slice(0, 4)}…(${m.length} chars)`);
}

function measureTools(tools: Array<{ name?: unknown; description?: unknown; inputSchema?: unknown; _meta?: unknown }>): {
  tokens: number;
  info: McpToolInfo[];
} {
  let totalTokens = 0;
  const info: McpToolInfo[] = [];

  for (const t of tools) {
    const name = typeof t.name === 'string' ? t.name : 'unknown_tool';
    const desc = typeof t.description === 'string' ? t.description : '';
    const schemaStr = t.inputSchema ? JSON.stringify(t.inputSchema) : '{}';
    // Include JSON tool wrapper overhead (~18 tokens per tool declaration)
    const tok = estimateTokens(`${name}\n${desc}\n${schemaStr}`) + 18;
    totalTokens += tok;
    info.push({
      name,
      tokens: tok,
      descriptionLength: desc.length,
      alwaysLoad: (t._meta as Record<string, unknown> | undefined)?.['anthropic/alwaysLoad'] === true || undefined,
    });
  }

  info.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  return { tokens: totalTokens, info };
}

/**
 * Safely spawns a local stdio MCP server, performs JSON-RPC `initialize` + `tools/list`,
 * measures exact tool schema token weights, and caches results for 60s.
 */
export async function probeMcpServer(
  serverName: string,
  config: McpServerConfig,
  cwd: string,
  timeoutMs = 2200,
): Promise<McpProbeResult> {
  const key = cacheKey(serverName, config, cwd);
  const cached = probeCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }

  if (config.url && !config.command) {
    const res: McpProbeResult = {
      probed: false,
      startupTokens: 800,
      tools: [],
      probeError: 'Remote URL MCP server (estimated)',
    };
    probeCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, result: res });
    return res;
  }

  if (!config.command || typeof config.command !== 'string') {
    const res: McpProbeResult = {
      probed: false,
      startupTokens: 800,
      tools: [],
      probeError: 'Missing MCP command',
    };
    return res;
  }

function resolveCommandForPlatform(
  command: string,
  args: string[],
): { command: string; args: string[]; error?: string } {
  if (process.platform !== 'win32') {
    return { command, args };
  }
  const base = path.basename(command).toLowerCase();
  if (base === 'npx' || base === 'npx.cmd' || base === 'npm' || base === 'npm.cmd') {
    const cliName = base.startsWith('npx') ? 'npx-cli.js' : 'npm-cli.js';
    const nodeDir = path.dirname(process.execPath);
    const candidates = [
      path.join(nodeDir, 'node_modules', 'npm', 'bin', cliName),
      path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', cliName),
    ];
    for (const cliPath of candidates) {
      if (fs.existsSync(cliPath)) {
        return { command: process.execPath, args: [cliPath, ...args] };
      }
    }
  }
  if (base.endsWith('.cmd') || base.endsWith('.bat')) {
    return {
      command,
      args,
      error: `Skipped Windows batch shim (${base}) without shell`,
    };
  }
  return { command, args };
}

  const rawArgs = Array.isArray(config.args) ? config.args.map(String) : [];
  const resolved = resolveCommandForPlatform(config.command, rawArgs);
  if (resolved.error) {
    return {
      probed: false,
      startupTokens: 800,
      tools: [],
      probeError: resolved.error,
    };
  }
  const spawnCmd = resolved.command;
  const args = resolved.args;

  const result = await new Promise<McpProbeResult>((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn> | null = null;
    let buffer = '';
    let stderrBuf = '';

    const finish = (res: McpProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && !child.killed) {
        try {
          child.kill();
        } catch {
          // Ignore kill errors
        }
      }
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({
        probed: false,
        startupTokens: 800,
        tools: [],
        probeError: `Probe timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    try {
      child = spawn(spawnCmd, args, {
        cwd,
        env: { ...process.env, ...(config.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch (err) {
      finish({
        probed: false,
        startupTokens: 800,
        tools: [],
        probeError: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    child.on('error', (err) => {
      finish({
        probed: false,
        startupTokens: 800,
        tools: [],
        probeError: err.message,
      });
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 512) {
        stderrBuf += chunk.toString('utf8');
      }
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const msg = JSON.parse(trimmed) as {
            id?: number;
            result?: { tools?: Array<{ name?: unknown; description?: unknown; inputSchema?: unknown; _meta?: unknown }> };
            error?: { message?: string };
          };
          if (msg.id === 2) {
            if (msg.error) {
              finish({
                probed: false,
                startupTokens: 800,
                tools: [],
                probeError: msg.error.message || 'tools/list error',
              });
              return;
            }
            const rawTools = Array.isArray(msg.result?.tools) ? msg.result!.tools : [];
            const measured = measureTools(rawTools);
            finish({
              probed: true,
              startupTokens: measured.tokens,
              tools: measured.info,
            });
            return;
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
    });

    child.on('exit', (code) => {
      if (!settled) {
        finish({
          probed: false,
          startupTokens: 800,
          tools: [],
          probeError: redactTokens(stderrBuf.trim()) || `Exited with code ${code ?? 'unknown'}`,
        });
      }
    });

    // Send initialize, initialized notification, and tools/list
    try {
      const initReq = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'cntxray', version: '0.2.0' },
        },
      });
      const initializedNotif = JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      });
      const listReq = JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      });
      child.stdin?.write(`${initReq}\n${initializedNotif}\n${listReq}\n`);
    } catch (err) {
      finish({
        probed: false,
        startupTokens: 800,
        tools: [],
        probeError: err instanceof Error ? err.message : String(err),
      });
    }
  });

  if (result.probed || result.probeError) {
    probeCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, result });
  }
  return result;
}
