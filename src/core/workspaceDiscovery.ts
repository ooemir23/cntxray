import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DiscoveredWorkspace {
  path: string;
  name: string;
  source: 'antigravity' | 'cursor' | 'vscode' | 'nearby';
  status: 'open' | 'recent' | 'nearby';
}

interface StorageJsonShape {
  windowsState?: {
    lastActiveWindow?: { folder?: string };
    openedWindows?: Array<{ folder?: string; workspaceIdentifier?: { configPath?: string } }>;
  };
  backupWorkspaces?: {
    folders?: Array<{ folderUri?: string }>;
  };
  profileAssociations?: {
    workspaces?: Record<string, unknown>;
  };
}

const STATUS_RANK: Record<DiscoveredWorkspace['status'], number> = {
  open: 3,
  recent: 2,
  nearby: 1,
};

const SOURCE_RANK: Record<DiscoveredWorkspace['source'], number> = {
  antigravity: 4,
  cursor: 3,
  vscode: 2,
  nearby: 1,
};

const PROJECT_MARKERS = [
  '.git',
  'package.json',
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'build.gradle',
  'build.gradle.kts',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
];

function getIdeStoragePath(
  appName: string,
  homeDir: string,
  appDataDir?: string,
): string {
  if (appDataDir) {
    return path.join(appDataDir, appName, 'User', 'globalStorage', 'storage.json');
  }
  if (process.platform === 'win32') {
    const base = process.env.APPDATA ?? path.join(homeDir, 'AppData', 'Roaming');
    return path.join(base, appName, 'User', 'globalStorage', 'storage.json');
  }
  if (process.platform === 'darwin') {
    return path.join(
      homeDir,
      'Library',
      'Application Support',
      appName,
      'User',
      'globalStorage',
      'storage.json',
    );
  }
  return path.join(homeDir, '.config', appName, 'User', 'globalStorage', 'storage.json');
}

function uriToExistingDir(uriOrPath: unknown): string | null {
  if (typeof uriOrPath !== 'string' || !uriOrPath.trim()) return null;
  let fsPath: string;
  try {
    fsPath = uriOrPath.startsWith('file://')
      ? fileURLToPath(uriOrPath)
      : path.resolve(uriOrPath);
  } catch {
    return null;
  }

  const normalized = path.resolve(fsPath);
  if (/[/\\]\.gemini[/\\]antigravity[/\\]playground[/\\]/i.test(normalized)) {
    return null;
  }
  try {
    if (!fs.existsSync(normalized)) return null;
    if (!fs.statSync(normalized).isDirectory()) return null;
    return normalized;
  } catch {
    return null;
  }
}

function normKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function upsertWorkspace(
  map: Map<string, DiscoveredWorkspace>,
  dirPath: string,
  source: DiscoveredWorkspace['source'],
  status: DiscoveredWorkspace['status'],
): void {
  const key = normKey(dirPath);
  const existing = map.get(key);
  const candidate: DiscoveredWorkspace = {
    path: dirPath,
    name: path.basename(dirPath) || dirPath,
    source,
    status,
  };
  if (!existing) {
    map.set(key, candidate);
    return;
  }
  const existingScore = STATUS_RANK[existing.status] * 10 + SOURCE_RANK[existing.source];
  const candScore = STATUS_RANK[candidate.status] * 10 + SOURCE_RANK[candidate.source];
  if (candScore > existingScore) {
    map.set(key, candidate);
  }
}

function scanIdeStorage(
  appName: string,
  source: 'antigravity' | 'cursor' | 'vscode',
  homeDir: string,
  appDataDir: string | undefined,
  map: Map<string, DiscoveredWorkspace>,
): void {
  const storagePath = getIdeStoragePath(appName, homeDir, appDataDir);
  if (!fs.existsSync(storagePath)) return;

  let parsed: StorageJsonShape;
  try {
    const raw = fs.readFileSync(storagePath, 'utf8');
    parsed = JSON.parse(raw) as StorageJsonShape;
  } catch {
    return;
  }

  const openUris: unknown[] = [
    parsed.windowsState?.lastActiveWindow?.folder,
    ...(parsed.windowsState?.openedWindows ?? []).map((w) => w?.folder),
    ...(parsed.backupWorkspaces?.folders ?? []).map((f) => f?.folderUri),
  ];

  for (const uri of openUris) {
    const dir = uriToExistingDir(uri);
    if (dir) upsertWorkspace(map, dir, source, 'open');
  }

  const recentKeys = Object.keys(parsed.profileAssociations?.workspaces ?? {})
    .reverse()
    .slice(0, 20);
  for (const uri of recentKeys) {
    const dir = uriToExistingDir(uri);
    if (dir) upsertWorkspace(map, dir, source, 'recent');
  }
}

function scanNearbySiblings(
  currentWorkspace: string,
  map: Map<string, DiscoveredWorkspace>,
): void {
  const resolved = path.resolve(currentWorkspace);
  const parent = path.dirname(resolved);
  if (!parent || parent === resolved) return;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const childPath = path.join(parent, entry.name);
    const hasMarker = PROJECT_MARKERS.some((marker) =>
      fs.existsSync(path.join(childPath, marker)),
    );
    if (hasMarker) {
      upsertWorkspace(map, childPath, 'nearby', 'nearby');
    }
  }
}

export function discoverWorkspaces(options: {
  currentWorkspace: string;
  homeDir?: string;
  appDataDir?: string;
}): DiscoveredWorkspace[] {
  const homeDir = options.homeDir ?? os.homedir();
  const map = new Map<string, DiscoveredWorkspace>();

  scanIdeStorage('Antigravity', 'antigravity', homeDir, options.appDataDir, map);
  scanIdeStorage('Cursor', 'cursor', homeDir, options.appDataDir, map);
  scanIdeStorage('Code', 'vscode', homeDir, options.appDataDir, map);
  scanNearbySiblings(options.currentWorkspace, map);

  const list = [...map.values()];
  list.sort((a, b) => {
    const statusDiff = STATUS_RANK[b.status] - STATUS_RANK[a.status];
    if (statusDiff !== 0) return statusDiff;
    const sourceDiff = SOURCE_RANK[b.source] - SOURCE_RANK[a.source];
    if (sourceDiff !== 0) return sourceDiff;
    return a.name.localeCompare(b.name);
  });

  return list.slice(0, 25);
}
