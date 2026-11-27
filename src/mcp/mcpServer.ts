import path from 'node:path';
import { saveWorkspaceProfile } from '../core/profile.js';
import { scanEnvironmentAsync } from '../core/scanner.js';
import { applySplitCandidate } from '../core/splitter.js';
import { localizeDiagnostic, resolveLocale } from '../i18n/index.js';
import type { AgentKind } from '../types.js';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'cntxray', version: '0.2.0' };

const TOOLS = [
  {
    name: 'cntxray_scan',
    description:
      'Scan workspace and global AI agent configs (Antigravity, Claude, Cursor, Copilot, MCP) to measure startup token tax, attention load, and per-agent lens breakdown.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Workspace directory path (default: cwd)' },
        agentLens: {
          type: 'string',
          enum: ['all', 'claude', 'cursor', 'copilot', 'codex', 'gemini', 'antigravity', 'windsurf', 'cline'],
          description: 'Filter summary by active agent lens',
        },
        probeMcp: { type: 'boolean', description: 'Probe local stdio MCP servers for exact tool counts (default: true)' },
        lang: { type: 'string', description: 'Locale code (en, tr)' },
      },
    },
  },
  {
    name: 'cntxray_audit',
    description:
      'Audit AI context configuration for stack mismatches, silent 24KB rule truncations, MCP schema bloat, instruction overload, fluff, skill collisions, and unused high-cost items.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Workspace directory path (default: cwd)' },
        lang: { type: 'string', description: 'Locale code for diagnostic messages (en, tr)' },
      },
    },
  },
  {
    name: 'cntxray_split_rule',
    description:
      'List bloated H2 rule sections that can be extracted into progressive-disclosure SKILL.md files, or apply a specific split candidate safely inside the workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Workspace directory path (default: cwd)' },
        candidateId: { type: 'string', description: 'Split candidate ID to apply (e.g. split-1)' },
        apply: { type: 'boolean', description: 'Set true to write SKILL.md and trim source rule file' },
      },
    },
  },
  {
    name: 'cntxray_save_profile',
    description:
      'Save a workspace .cntxray.json context budget profile (preferred agent lens, max startup token cap, or disabled item IDs).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Workspace directory path (default: cwd)' },
        preferredAgent: { type: 'string', enum: ['all', 'claude', 'cursor', 'copilot', 'codex', 'gemini', 'antigravity', 'windsurf', 'cline'] },
        maxStartupTokens: { type: 'number', description: 'Max startup token budget for CI mode' },
        disabledItemIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Simulated or preferred disabled item IDs',
        },
      },
    },
  },
];

function writeResponse(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
}

function sendResult(id: string | number | null | undefined, result: unknown): void {
  if (id === undefined) return;
  writeResponse({ id, result });
}

function sendError(id: string | number | null | undefined, code: number, message: string): void {
  if (id === undefined) return;
  writeResponse({ id, error: { code, message } });
}

async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
  defaultCwd: string,
  trustWorkspaceMcp = false,
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const workspaceRoot =
    typeof args.workspaceRoot === 'string' && args.workspaceRoot.trim()
      ? path.resolve(args.workspaceRoot)
      : defaultCwd;
  // Tool args come from the model (prompt-injectable), so trust only covers the launch workspace.
  const trustWs = trustWorkspaceMcp && workspaceRoot === defaultCwd;
  const lang = resolveLocale(typeof args.lang === 'string' ? args.lang : 'en');

  if (name === 'cntxray_scan') {
    const probeMcp = args.probeMcp !== false;
    const lens =
      typeof args.agentLens === 'string' ? args.agentLens : 'all';
    const report = await scanEnvironmentAsync({ workspaceRoot, includeGlobal: true, probeMcp, trustWorkspaceMcp: trustWs });
    const payload = {
      workspaceRoot: report.workspaceRoot,
      stack: report.stack.detected,
      activeLens: report.agentLenses[lens] ?? report.agentLenses.all,
      agentLenses: report.agentLenses,
      attention: report.attention,
      telemetry: { sessionsScanned: report.telemetry.sessionsScanned },
      summary: report.summary,
      topConsumers: report.items
        .filter((i) => i.enabled && i.startupTokens > 0)
        .slice(0, 12)
        .map((i) => ({
          id: i.id,
          name: i.name,
          agent: i.agent,
          category: i.category,
          scope: i.scope,
          startupTokens: i.startupTokens,
          lazyTokens: i.lazyTokens,
          probed: i.meta?.probed ?? false,
          sessionHits: i.meta?.sessionHits,
        })),
    };
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
  }

  if (name === 'cntxray_audit') {
    const report = await scanEnvironmentAsync({ workspaceRoot, includeGlobal: true, probeMcp: true, trustWorkspaceMcp: trustWs });
    const localizedDiagnostics = report.diagnostics.map((d) => localizeDiagnostic(d, lang));
    const payload = {
      workspaceRoot: report.workspaceRoot,
      healthScore: report.summary.healthScore,
      grade: report.summary.grade,
      attention: report.attention,
      diagnostics: localizedDiagnostics,
      splitCandidates: report.splitCandidates.map((c) => ({
        id: c.id,
        heading: c.heading,
        source: c.sourceRelativePath,
        targetSkill: c.targetSkillRelativePath,
        savedPerTurn: c.savedPerTurn,
        saved30Turns: c.saved30Turns,
      })),
    };
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
  }

  if (name === 'cntxray_split_rule') {
    const report = await scanEnvironmentAsync({ workspaceRoot, includeGlobal: false, probeMcp: false });
    const candidateId = typeof args.candidateId === 'string' ? args.candidateId : undefined;
    const apply = args.apply === true;

    if (apply && candidateId) {
      const cand = report.splitCandidates.find((c) => c.id === candidateId);
      if (!cand) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Split candidate not found: ${candidateId}` }],
        };
      }
      const res = applySplitCandidate(workspaceRoot, cand, false);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                createdSkill: res.targetSkillPath,
                updatedRule: res.sourcePath,
                savedPerTurn: cand.savedPerTurn,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            report.splitCandidates.map((c) => ({
              id: c.id,
              heading: c.heading,
              source: c.sourceRelativePath,
              targetSkill: c.targetSkillRelativePath,
              beforeTokens: c.beforeTokens,
              afterTokens: c.afterTokens,
              savedPerTurn: c.savedPerTurn,
            })),
            null,
            2,
          ),
        },
      ],
    };
  }

  if (name === 'cntxray_save_profile') {
    const saved = saveWorkspaceProfile(workspaceRoot, {
      preferredAgent:
        typeof args.preferredAgent === 'string'
          ? (args.preferredAgent as AgentKind | 'all')
          : undefined,
      maxStartupTokens:
        typeof args.maxStartupTokens === 'number' ? args.maxStartupTokens : undefined,
      disabledItemIds: Array.isArray(args.disabledItemIds)
        ? args.disabledItemIds.filter((x): x is string => typeof x === 'string')
        : undefined,
    });
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, profile: saved }, null, 2) }] };
  }

  return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
}

export function startMcpServer(defaultCwd = process.cwd(), trustWorkspaceMcp = false): void {
  let buffer = '';
  process.stdin.setEncoding('utf8');

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }

    const { id, method, params } = req;
    if (!method) {
      sendError(id, -32600, 'Invalid Request');
      return;
    }

    if (method === 'initialize') {
      sendResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === 'notifications/initialized') {
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : '';
      const toolArgs =
        params?.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const res = await handleToolCall(toolName, toolArgs, defaultCwd, trustWorkspaceMcp);
        sendResult(id, res);
      } catch (err) {
        sendResult(id, {
          isError: true,
          content: [
            { type: 'text', text: err instanceof Error ? err.message : String(err) },
          ],
        });
      }
      return;
    }

    if (id !== undefined) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  };

  let queue = Promise.resolve();
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      queue = queue.then(() => processLine(line));
    }
  });

  process.stdin.on('end', () => {
    queue.finally(() => process.exit(0));
  });
}
