import fs from 'node:fs';
import path from 'node:path';
import type { StackProfile } from '../types.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'target',
  '.venv',
  'venv',
]);

function safeReadText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function addSignal(
  signals: Record<string, string[]>,
  tag: string,
  evidence: string,
): void {
  if (!signals[tag]) signals[tag] = [];
  if (!signals[tag].includes(evidence)) {
    signals[tag].push(evidence);
  }
}

function inspectDirectory(
  dir: string,
  relPrefix: string,
  signals: Record<string, string[]>,
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const name = entry.name;
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    const full = path.join(dir, name);

    if (entry.isDirectory()) {
      if (name === 'android' && fs.existsSync(path.join(full, 'build.gradle'))) {
        addSignal(signals, 'android', rel);
      }
      continue;
    }

    if (
      name === 'build.gradle' ||
      name === 'build.gradle.kts' ||
      name === 'settings.gradle' ||
      name === 'settings.gradle.kts' ||
      name === 'AndroidManifest.xml'
    ) {
      addSignal(signals, 'android', rel);
    } else if (name === 'pubspec.yaml') {
      addSignal(signals, 'flutter', rel);
      const raw = safeReadText(full);
      if (raw && /firebase_/i.test(raw)) {
        addSignal(signals, 'firebase', `${rel} (firebase_*)`);
      }
    } else if (name === 'firebase.json' || name === '.firebaserc') {
      addSignal(signals, 'firebase', rel);
    } else if (name === 'pyproject.toml' || name === 'requirements.txt') {
      addSignal(signals, 'python', rel);
      const raw = safeReadText(full);
      if (raw && /\b(biopython|rdkit|biotite|pysam|scanpy)\b/i.test(raw)) {
        addSignal(signals, 'science-bio', `${rel} (bio/chem deps)`);
      }
    } else if (name === 'Cargo.toml') {
      addSignal(signals, 'rust', rel);
    } else if (name === 'go.mod') {
      addSignal(signals, 'go', rel);
    } else if (name === 'tsconfig.json') {
      addSignal(signals, 'node-ts', rel);
    } else if (name === 'index.html') {
      addSignal(signals, 'web', rel);
    } else if (/\.(pdb|cif|fasta|fa|fastq|mol2|sdf)$/i.test(name)) {
      addSignal(signals, 'science-bio', rel);
    } else if (name === 'package.json') {
      addSignal(signals, 'node-ts', rel);
      const raw = safeReadText(full);
      if (raw) {
        try {
          const pkg = JSON.parse(raw) as {
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
          };
          const deps = {
            ...(pkg.dependencies ?? {}),
            ...(pkg.devDependencies ?? {}),
          };
          const depNames = Object.keys(deps);
          const webLibs = [
            'react',
            'next',
            'vite',
            'vue',
            'svelte',
            '@angular/core',
            'astro',
            'tailwindcss',
          ];
          const matchedWeb = webLibs.filter((lib) => depNames.includes(lib));
          if (matchedWeb.length > 0) {
            addSignal(signals, 'web', `${rel} (${matchedWeb.join(', ')})`);
          }
          if (depNames.some((d) => d === 'firebase' || d.startsWith('@firebase/') || d === 'firebase-admin')) {
            addSignal(signals, 'firebase', `${rel} (firebase)`);
          }
          if (depNames.some((d) => d === 'react-native' || d === 'expo')) {
            addSignal(signals, 'android', `${rel} (mobile)`);
          }
        } catch {
          // Ignore malformed package.json
        }
      }
    }
  }
}

export function detectWorkspaceStack(workspaceRoot: string): StackProfile {
  const signals: Record<string, string[]> = {};
  inspectDirectory(workspaceRoot, '', signals);

  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(workspaceRoot, { withFileTypes: true });
  } catch {
    return { detected: [], signals };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    inspectDirectory(path.join(workspaceRoot, entry.name), entry.name, signals);

    // Check common Android manifest location app/src/main/AndroidManifest.xml
    const manifestPath = path.join(
      workspaceRoot,
      entry.name,
      'src',
      'main',
      'AndroidManifest.xml',
    );
    if (fs.existsSync(manifestPath)) {
      addSignal(signals, 'android', `${entry.name}/src/main/AndroidManifest.xml`);
    }
  }

  return {
    detected: Object.keys(signals).sort(),
    signals,
  };
}

export function inferDomainTags(name: string, description = ''): string[] {
  const hay = `${name} ${description}`.toLowerCase();
  const tags = new Set<string>();

  if (/\b(android|kotlin|compose|avd|adb|gradle)\b/.test(hay)) {
    tags.add('android');
  }
  if (/\b(chrome|devtools|web|lcp|a11y|html|css|react|next|vue|svelte|frontend|browser|dom|cookie)\b/.test(hay)) {
    tags.add('web');
  }
  if (/\b(firebase|firestore|fcm)\b/.test(hay)) {
    tags.add('firebase');
  }
  if (/\b(flutter|dart)\b/.test(hay)) {
    tags.add('flutter');
  }
  if (
    /\b(chemistry|genomics|structural-biology|scientific|science-overview|protein|molecule|rdkit|biopython|pdb|alphafold|uniprot|fda|clinical|pubmed)\b/.test(
      hay,
    )
  ) {
    tags.add('science-bio');
  }
  if (/\b(python|pytest|django|fastapi|flask|poetry|uv)\b/.test(hay)) {
    tags.add('python');
  }
  if (/\b(rust|cargo)\b/.test(hay)) {
    tags.add('rust');
  }
  if (/\b(golang|\bgo\b)\b/.test(hay)) {
    tags.add('go');
  }

  if (tags.size === 0) {
    tags.add('general');
  }
  return [...tags];
}
