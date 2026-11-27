import fs from 'node:fs';
import path from 'node:path';
import type { AgentKind, WorkspaceProfile } from '../types.js';

export const PROFILE_FILENAME = '.cntxray.json';

function assertProfilePath(workspaceRoot: string): string {
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedTarget = path.resolve(resolvedRoot, PROFILE_FILENAME);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel !== PROFILE_FILENAME) {
    throw new Error('Invalid profile path');
  }
  return resolvedTarget;
}

export function loadWorkspaceProfile(workspaceRoot: string): WorkspaceProfile | null {
  try {
    const filePath = assertProfilePath(workspaceRoot);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<WorkspaceProfile>;
    if (!parsed || typeof parsed !== 'object') return null;

    return {
      version: 1,
      preferredAgent:
        typeof parsed.preferredAgent === 'string'
          ? (parsed.preferredAgent as AgentKind | 'all')
          : undefined,
      maxStartupTokens:
        typeof parsed.maxStartupTokens === 'number' && parsed.maxStartupTokens >= 0
          ? parsed.maxStartupTokens
          : undefined,
      disabledItemIds: Array.isArray(parsed.disabledItemIds)
        ? parsed.disabledItemIds.filter((x): x is string => typeof x === 'string')
        : undefined,
      updatedAt:
        typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveWorkspaceProfile(
  workspaceRoot: string,
  partial: {
    preferredAgent?: AgentKind | 'all';
    maxStartupTokens?: number;
    disabledItemIds?: string[];
  },
): WorkspaceProfile {
  const filePath = assertProfilePath(workspaceRoot);
  const existing = loadWorkspaceProfile(workspaceRoot);

  const next: WorkspaceProfile = {
    version: 1,
    preferredAgent: partial.preferredAgent ?? existing?.preferredAgent ?? 'all',
    maxStartupTokens:
      partial.maxStartupTokens !== undefined
        ? partial.maxStartupTokens
        : existing?.maxStartupTokens,
    disabledItemIds:
      partial.disabledItemIds !== undefined
        ? partial.disabledItemIds
        : existing?.disabledItemIds ?? [],
    updatedAt: new Date().toISOString(),
  };

  fs.writeFileSync(filePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}
