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

/**
 * Problems that would make --ci silently ignore the config: unreadable JSON, unknown lens names
 * in budgets, or non-numeric budget values. Empty when the file is fine or absent.
 */
export function validateProfileFile(workspaceRoot: string, lenses: string[]): string[] {
  const filePath = path.join(path.resolve(workspaceRoot), PROFILE_FILENAME);
  if (!fs.existsSync(filePath)) return [];
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return [`not valid JSON (${err instanceof Error ? err.message : String(err)})`];
  }
  const errors: string[] = [];
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (parsed.maxStartupTokens !== undefined && !num(parsed.maxStartupTokens)) errors.push('maxStartupTokens must be a non-negative number');
  if (parsed.contextWindow !== undefined && !(num(parsed.contextWindow) && (parsed.contextWindow as number) > 0)) errors.push('contextWindow must be a positive number');
  if (parsed.budgets !== undefined) {
    if (!parsed.budgets || typeof parsed.budgets !== 'object' || Array.isArray(parsed.budgets)) errors.push('budgets must be an object like { "claude": 4000 }');
    else for (const [k, v] of Object.entries(parsed.budgets)) {
      if (!lenses.includes(k)) errors.push(`budgets.${k}: unknown lens (use one of: ${lenses.join(', ')})`);
      if (!num(v)) errors.push(`budgets.${k} must be a non-negative number`);
    }
  }
  return errors;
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
      contextWindow:
        typeof parsed.contextWindow === 'number' && parsed.contextWindow > 0 ? parsed.contextWindow : undefined,
      budgets:
        parsed.budgets && typeof parsed.budgets === 'object'
          ? Object.fromEntries(
              Object.entries(parsed.budgets).filter(([, v]) => typeof v === 'number' && v >= 0),
            )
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
    contextWindow: existing?.contextWindow,
    budgets: existing?.budgets,
    updatedAt: new Date().toISOString(),
  };

  // A cloned repo could ship .cntxray.json as a symlink to e.g. ~/.bashrc; never write through it.
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`Refusing to write ${PROFILE_FILENAME}: it is a symbolic link`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}
