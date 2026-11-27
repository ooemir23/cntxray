import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanEnvironment } from '../src/core/scanner.js';
import { applySplitCandidate } from '../src/core/splitter.js';

describe('scanner, auditor, and splitter integration', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cntxray-int-'));
  const homeDir = path.join(tempRoot, 'home');
  const workspace = path.join(tempRoot, 'workspace');

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('scans multi-agent configs, flags real issues, and applies Rule -> Skill split safely', () => {
    // Setup mock home (~/.gemini/config + ~/.claude)
    const geminiPlugins = path.join(homeDir, '.gemini', 'config', 'plugins');
    fs.mkdirSync(path.join(geminiPlugins, 'chemistry', 'skills', 'rdkit'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(geminiPlugins, 'chemistry', 'plugin.json'),
      JSON.stringify({ name: 'chemistry', description: 'Chemistry and molecule tools' }),
    );
    fs.writeFileSync(
      path.join(geminiPlugins, 'chemistry', 'skills', 'rdkit', 'SKILL.md'),
      '---\nname: rdkit\ndescription: Molecule manipulation with RDKit\n---\n\nFull body instructions.',
    );

    fs.mkdirSync(path.join(geminiPlugins, 'genomics', 'skills', 'blast'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(geminiPlugins, 'genomics', 'plugin.json'),
      JSON.stringify({ name: 'genomics', description: 'Genomics toolkit' }),
    );
    fs.writeFileSync(
      path.join(geminiPlugins, 'genomics', 'skills', 'blast', 'SKILL.md'),
      '---\nname: blast\ndescription: Sequence alignment\n---\n\nBody.',
    );

    fs.writeFileSync(
      path.join(homeDir, '.gemini', 'config', 'config.json'),
      JSON.stringify({
        plugins: {
          chemistry: { enabled: true },
          genomics: { enabled: false },
        },
      }),
    );

    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.claude', 'CLAUDE.md'),
      'Global Claude instructions.',
    );

    // Setup mock Android + Node workspace
    fs.mkdirSync(path.join(workspace, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, 'package.json'),
      JSON.stringify({
        name: 'sample-app',
        scripts: { build: 'tsc', test: 'node --test' },
      }),
    );
    fs.writeFileSync(path.join(workspace, 'build.gradle'), 'plugins { id "com.android.application" }');

    const longLines = Array.from(
      { length: 30 },
      (_, idx) => `- Step ${idx + 1}: Verify keystore signing, release artifact checksum, and rollback checklist.`,
    ).join('\n');

    fs.writeFileSync(
      path.join(workspace, 'AGENTS.md'),
      `# Workspace Rules

Always use pnpm for dependency installation.
Check \`src/missing/file.ts\` and run \`npm run deploy-prod\` before release.

## Release Deployment Checklist
${longLines}
`,
    );

    fs.writeFileSync(
      path.join(workspace, 'CLAUDE.md'),
      `# Claude Rules

Always use npm for package management.
`,
    );

    fs.writeFileSync(
      path.join(workspace, '.cursor', 'rules', 'kotlin.mdc'),
      `---
globs: "**/*.kt"
alwaysApply: false
---

Prefer data classes for immutable state.`,
    );

    const report = scanEnvironment({
      workspaceRoot: workspace,
      includeGlobal: true,
      homeDir,
    });

    assert.ok(report.stack.detected.includes('android'));
    assert.ok(report.stack.detected.includes('node-ts'));

    // Disabled genomics plugin should not count toward activeStartupTokens
    const chem = report.items.find((i) => i.meta?.pluginDir === 'chemistry');
    const gen = report.items.find((i) => i.meta?.pluginDir === 'genomics');
    assert.equal(chem?.enabled, true);
    assert.equal(gen?.enabled, false);
    assert.ok(report.summary.disabledSavedTokens >= (gen?.startupTokens ?? 0));

    // Conditional cursor rule should have 0 startupTokens and > 0 lazyTokens
    const cursorRule = report.items.find((i) => i.name === '.cursor/rules/kotlin.mdc');
    assert.equal(cursorRule?.startupTokens, 0);
    assert.ok((cursorRule?.lazyTokens ?? 0) > 0);
    assert.equal(cursorRule?.meta?.conditional, true);

    // Diagnostics should catch stack mismatch, dead file, dead script, and package manager conflict
    const codes = new Set(report.diagnostics.map((d) => d.code));
    assert.ok(codes.has('STACK_MISMATCH'), 'expected STACK_MISMATCH');
    assert.ok(codes.has('DEAD_FILE_REFERENCE'), 'expected DEAD_FILE_REFERENCE');
    assert.ok(codes.has('DEAD_SCRIPT_REFERENCE'), 'expected DEAD_SCRIPT_REFERENCE');
    assert.ok(codes.has('CROSS_AGENT_CONFLICT'), 'expected CROSS_AGENT_CONFLICT');

    // Split candidate should exist for "Release Deployment Checklist"
    assert.ok(report.splitCandidates.length >= 1);
    const candidate = report.splitCandidates[0];
    assert.equal(candidate.slug, 'release-deployment-checklist');
    assert.ok(candidate.savedPerTurn > 0);

    // Apply split and verify rescan reduces startup tokens
    applySplitCandidate(workspace, candidate);
    assert.ok(fs.existsSync(candidate.targetSkillPath));

    const afterReport = scanEnvironment({
      workspaceRoot: workspace,
      includeGlobal: true,
      homeDir,
    });
    assert.ok(
      afterReport.summary.activeStartupTokens < report.summary.activeStartupTokens,
      'activeStartupTokens should drop after splitting rule into skill',
    );
  });
});
