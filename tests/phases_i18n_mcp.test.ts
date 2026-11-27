import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadWorkspaceProfile, saveWorkspaceProfile } from '../src/core/profile.js';
import { scanEnvironment, scanEnvironmentAsync } from '../src/core/scanner.js';
import { applySplitCandidate } from '../src/core/splitter.js';
import { discoverWorkspaces } from '../src/core/workspaceDiscovery.js';
import {
  getAvailableLocales,
  localizeDiagnostic,
  registerLocale,
  t,
} from '../src/i18n/index.js';

describe('Phases 1-3, extensible i18n, and live MCP introspection', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cntxray-p13-'));

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('supports EN primary, TR localization, and pluggable registerLocale fallback', () => {
    assert.equal(t('en', 'ui.metricStartupTax'), 'Startup Tax');
    assert.equal(t('tr', 'ui.metricStartupTax'), 'Başlangıç Yükü');

    registerLocale(
      { code: 'de', label: 'DE', nativeName: 'Deutsch' },
      { ui: { metricStartupTax: 'Start-Token-Steuer' } },
    );
    const locales = getAvailableLocales();
    assert.ok(locales.some((l) => l.code === 'en'));
    assert.ok(locales.some((l) => l.code === 'tr'));
    assert.ok(locales.some((l) => l.code === 'de'));
    assert.equal(t('de', 'ui.metricStartupTax'), 'Start-Token-Steuer');
    // Unspecified key falls back cleanly to English
    assert.equal(t('de', 'ui.rescan'), 'Rescan');

    const localized = localizeDiagnostic(
      {
        id: 'd1',
        code: 'RULE_TRUNCATED',
        severity: 'error',
        title: 'en title',
        message: 'en msg',
        params: { name: 'GEMINI.md', truncatedBytes: '500', truncatedLines: 12 },
      },
      'tr',
    );
    assert.ok(localized.title.includes('24 KB'));
    assert.ok(localized.message.includes('GEMINI.md'));
    assert.ok(localized.message.includes('500'));
  });

  it('Phase 1: resolves @imports, subdir scoping, 24KB truncation, fluff, directives, and agentLenses', () => {
    const ws = path.join(tempRoot, 'phase1');
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'packages', 'sub'), { recursive: true });

    fs.writeFileSync(path.join(ws, 'docs', 'extra.md'), 'Extra imported architecture details '.repeat(25));
    const manyDirectives = Array.from(
      { length: 40 },
      (_, idx) => `- You MUST strictly follow directive #${idx + 1}.`,
    ).join('\n');

    fs.writeFileSync(
      path.join(ws, 'CLAUDE.md'),
      `# Claude\n@docs/extra.md\n@docs/missing.md\nWrite clean code.\nFollow best practices.\n${manyDirectives}\n`,
    );

    // >24KB GEMINI.md to trigger RULE_TRUNCATED
    const hugeLines = Array.from({ length: 700 }, (_, i) => `Rule line ${i}: keep strict API boundaries intact.`).join('\n');
    fs.writeFileSync(path.join(ws, 'GEMINI.md'), hugeLines);

    // Subdirectory AGENTS.md should be lazy/scopedSubdir, not startup
    fs.writeFileSync(path.join(ws, 'packages', 'sub', 'AGENTS.md'), 'Subpackage local instructions.');

    const report = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });

    const claudeItem = report.items.find((i) => i.name === 'CLAUDE.md');
    assert.ok(claudeItem);
    assert.ok(claudeItem.meta?.imports?.includes('docs/extra.md'));
    assert.ok(claudeItem.meta?.missingImports?.includes('docs/missing.md'));
    assert.ok((claudeItem.meta?.fluffCount ?? 0) >= 2);
    assert.ok((claudeItem.meta?.imperativeCount ?? 0) >= 40);

    const subItem = report.items.find((i) => i.name === 'packages/sub/AGENTS.md');
    assert.ok(subItem);
    assert.equal(subItem.startupTokens, 0);
    assert.ok(subItem.lazyTokens > 0);
    assert.equal(subItem.meta?.scopedSubdir, true);

    const codes = new Set(report.diagnostics.map((d) => d.code));
    assert.ok(codes.has('RULE_TRUNCATED'));
    assert.ok(codes.has('DEAD_FILE_REFERENCE'));
    assert.ok(codes.has('ZERO_SIGNAL_FLUFF'));
    assert.ok(codes.has('INSTRUCTION_OVERLOAD'));

    assert.ok(report.agentLenses.claude.startupTokens > 0);
    assert.ok(report.agentLenses.antigravity.startupTokens > 0);
    assert.ok(report.attention.windowPct200k > 0);
  });

  it('Phase 2: scans session telemetry, detects skill routing issues, and splits CLAUDE.md to .claude/skills', () => {
    const home = path.join(tempRoot, 'p2-home');
    const ws = path.join(tempRoot, 'p2-ws');
    const projSessions = path.join(home, '.claude', 'projects', 'demo');
    fs.mkdirSync(projSessions, { recursive: true });
    fs.mkdirSync(path.join(ws, '.claude', 'skills', 'short-skill'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.agents', 'skills', 'deploy-a'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.agents', 'skills', 'deploy-b'), { recursive: true });

    // Create 5 session logs mentioning none of the expensive plugin
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(
        path.join(projSessions, `sess-${i}.jsonl`),
        JSON.stringify({ type: 'user', text: 'simple typescript refactor' }) + '\n',
      );
    }

    // Expensive active global plugin not mentioned in sessions
    const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'heavy-bio');
    fs.mkdirSync(path.join(pluginDir, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'heavy-bio' }));
    fs.writeFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'Bio rule '.repeat(160));

    // Weak skill description + colliding skill descriptions
    fs.writeFileSync(
      path.join(ws, '.claude', 'skills', 'short-skill', 'SKILL.md'),
      '---\nname: short-skill\ndescription: Short.\n---\nBody.',
    );
    const sharedTrigger =
      'Use when deploying kubernetes production cluster manifests helm charts rollback verification pipeline';
    fs.writeFileSync(
      path.join(ws, '.agents', 'skills', 'deploy-a', 'SKILL.md'),
      `---\nname: deploy-a\ndescription: ${JSON.stringify(sharedTrigger)}\n---\nBody A.`,
    );
    fs.writeFileSync(
      path.join(ws, '.agents', 'skills', 'deploy-b', 'SKILL.md'),
      `---\nname: deploy-b\ndescription: ${JSON.stringify(sharedTrigger)}\n---\nBody B.`,
    );

    const longBody = Array.from({ length: 30 }, (_, i) => `- Step ${i + 1}: Run database migration check.`).join('\n');
    fs.writeFileSync(
      path.join(ws, 'CLAUDE.md'),
      `# Project\n\n## Database Migrations\n${longBody}\n`,
    );

    const report = scanEnvironment({ workspaceRoot: ws, includeGlobal: true, homeDir: home });
    assert.equal(report.telemetry.sessionsScanned, 5);

    const codes = new Set(report.diagnostics.map((d) => d.code));
    assert.ok(codes.has('UNUSED_HIGH_COST_ITEM'));
    assert.ok(codes.has('WEAK_SKILL_DESCRIPTION'));
    assert.ok(codes.has('SKILL_TRIGGER_COLLISION'));

    const split = report.splitCandidates.find((c) => c.slug === 'database-migrations');
    assert.ok(split);
    assert.ok(split.targetSkillRelativePath.startsWith('.claude/skills/'));
    assert.ok(!split.updatedRuleContent.includes('See skill'));
    applySplitCandidate(ws, split);
    assert.ok(fs.existsSync(split.targetSkillPath));
  });

  it('Phase 3: probes live CntXRay MCP server tools/list and saves workspace profile', async () => {
    const ws = path.join(tempRoot, 'p3-ws');
    fs.mkdirSync(ws, { recursive: true });
    const cliDist = path.resolve(process.cwd(), 'dist', 'src', 'cli.js');
    assert.ok(fs.existsSync(cliDist), `Expected built CLI at ${cliDist}`);

    fs.writeFileSync(
      path.join(ws, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          cntxray: {
            command: process.execPath,
            args: [cliDist, 'mcp', ws],
          },
        },
      }),
    );

    const saved = saveWorkspaceProfile(ws, {
      preferredAgent: 'claude',
      maxStartupTokens: 5000,
    });
    assert.equal(saved.preferredAgent, 'claude');

    const report = await scanEnvironmentAsync({
      workspaceRoot: ws,
      includeGlobal: false,
      probeMcp: true,
      trustWorkspaceMcp: true,
    });

    const mcpItem = report.items.find((i) => i.category === 'mcp');
    assert.ok(mcpItem);
    assert.equal(mcpItem.meta?.probed, true);
    assert.equal(mcpItem.meta?.estimated, false);
    assert.equal(mcpItem.meta?.mcpTools?.length, 4);
    const toolNames = new Set(mcpItem.meta?.mcpTools?.map((x) => x.name));
    assert.ok(toolNames.has('cntxray_scan'));
    assert.ok(toolNames.has('cntxray_audit'));
    assert.ok(toolNames.has('cntxray_split_rule'));
    assert.ok(toolNames.has('cntxray_save_profile'));

    const loadedProfile = loadWorkspaceProfile(ws);
    assert.equal(loadedProfile?.maxStartupTokens, 5000);
  });

  it('Splitter Guard: preserves every-session/mandatory lines and formats description at word boundary', () => {
    const ws = path.join(tempRoot, 'splitter-guard');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'GEMINI.md'),
      [
        '# Gemini / Antigravity project guidance',
        '',
        'Before changing location detection, read `docs/LOC.md`.',
        '',
        '## Microsoft Store & GitHub parity (mandatory)',
        '',
        '- Start every session by syncing with GitHub (`git pull --ff-only origin main`) so every device and AI assistant works from the exact same baseline.',
        '- Every Microsoft Store submission (`.msix`) MUST match GitHub `origin/main` commit-for-commit: verify a clean working tree (`git status --porcelain` empty) and `HEAD == origin/main` before packaging and uploading to Partner Center.',
        '- Version strings in `src/core/commercial_config.h` (`kAppVersionW`) and `packaging/store.config.json` (`Version`) MUST match each other, be strictly higher than the previous Store submission, and be committed and pushed to `origin/main` before building or uploading the Store `.msix`.',
        '- Never upload a local-only, unpushed, or dirty build to Microsoft Partner Center. If a change is needed before submission, commit and push it to `origin/main` first, then rebuild.',
        '- Keep `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, and `.github/copilot-instructions.md` synchronized whenever project rules change.',
        '',
      ].join('\n'),
    );

    const report = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const cand = report.splitCandidates.find((c) => c.slug === 'microsoft-store-github-parity-mandatory');
    assert.ok(cand);
    assert.equal(cand.preservedAlwaysOnLines, 2);
    assert.equal(cand.hasMandatoryWarning, true);
    assert.ok(cand.updatedRuleContent.includes('git pull --ff-only origin main'));
    assert.ok(cand.updatedRuleContent.includes('synchronized'));
    assert.ok(!cand.skillMarkdown.includes('git pull --ff-only origin main'));
    assert.ok(!cand.skillMarkdown.includes(': - '));
    assert.ok(cand.skillMarkdown.includes('Every Microsoft Store submission'));

    const descLine = cand.skillMarkdown.split('\n').find((l) => l.startsWith('description:'));
    assert.ok(descLine);
    // Should end cleanly on a sentence/word boundary with punctuation, never mid-word
    assert.ok(descLine.endsWith('."'));

    applySplitCandidate(ws, cand);
    const updatedGemini = fs.readFileSync(path.join(ws, 'GEMINI.md'), 'utf8');
    assert.ok(updatedGemini.includes('git pull --ff-only origin main'));
    assert.ok(updatedGemini.includes('synchronized'));
  });

  it('Workspace discovery + Turkish imperatives + ellipsis/subdir path tolerance + bold-bullet splitter', () => {
    const appData = path.join(tempRoot, 'appdata');
    const projectsRoot = path.join(tempRoot, 'projeler');
    const wsOpen = path.join(projectsRoot, 'active-proj');
    const wsRecent = path.join(projectsRoot, 'recent-proj');
    const wsSibling = path.join(projectsRoot, 'sibling-proj');

    fs.mkdirSync(path.join(wsOpen, 'server', 'billing'), { recursive: true });
    fs.mkdirSync(wsRecent, { recursive: true });
    fs.mkdirSync(wsSibling, { recursive: true });
    fs.writeFileSync(path.join(wsOpen, 'server', 'billing', 'core.js'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(wsSibling, 'package.json'), '{"name":"sibling"}');

    const storageDir = path.join(appData, 'Antigravity', 'User', 'globalStorage');
    fs.mkdirSync(storageDir, { recursive: true });
    fs.writeFileSync(
      path.join(storageDir, 'storage.json'),
      JSON.stringify({
        windowsState: {
          lastActiveWindow: { folder: pathToFileURL(wsOpen).toString() },
        },
        profileAssociations: {
          workspaces: {
            [pathToFileURL(wsRecent).toString()]: 'default',
          },
        },
      }),
    );

    const discovered = discoverWorkspaces({
      currentWorkspace: wsOpen,
      homeDir: tempRoot,
      appDataDir: appData,
    });
    const openFound = discovered.find((d) => d.path === path.resolve(wsOpen));
    const recentFound = discovered.find((d) => d.path === path.resolve(wsRecent));
    const siblingFound = discovered.find((d) => d.path === path.resolve(wsSibling));
    assert.equal(openFound?.status, 'open');
    assert.equal(openFound?.source, 'antigravity');
    assert.equal(recentFound?.status, 'recent');
    assert.equal(siblingFound?.status, 'nearby');

    const longSteps = Array.from(
      { length: 8 },
      (_, idx) =>
        `  ${idx + 1}. **Adım ${idx + 1}:** Değişiklikleri staging dalına gönder, test sunucusunu kontrol et ve APK sürümünü doğrula; asla doğrudan main dalına push yapma.`,
    ).join('\n');

    fs.writeFileSync(
      path.join(wsOpen, 'CLAUDE.md'),
      [
        '# Proje Kuralları',
        '',
        '- SVG içinde `<text>` kullanma, doğrudan `main` dalına push yapma, animasyon ekleme, fiyatları koda yazma.',
        '- Yerel bileşen için `android/.../ui/nativeui/BigArenaView.kt` ve ödeme için `billing/core.js` dosyasına bak.',
        '',
        '- **Yayın akışı — üç adım:**',
        longSteps,
        '',
        '  **Play bildirimi (her zaman):** her değişiklikten sonra kullanıcıya tek satırla bilgi vermek gerekir.',
        '',
      ].join('\n'),
    );

    const report = scanEnvironment({ workspaceRoot: wsOpen, includeGlobal: false });
    const claude = report.items.find((i) => i.name === 'CLAUDE.md');
    assert.ok(claude);
    assert.ok((claude.meta?.imperativeCount ?? 0) >= 5);

    // Ellipsis placeholder and subdir-matched `billing/core.js` must NOT trigger false dead-file warnings
    const deadFileDiags = report.diagnostics.filter((d) => d.code === 'DEAD_FILE_REFERENCE');
    assert.equal(deadFileDiags.length, 0);

    // Bold-bullet fallback should extract `Yayın akışı` with Turkish slug and preserve `Play bildirimi (her zaman)`
    const split = report.splitCandidates.find((c) => c.slug === 'yayin-akisi');
    assert.ok(split);
    assert.equal(split.preservedAlwaysOnLines, 1);
    assert.ok(split.targetSkillRelativePath.startsWith('.claude/skills/yayin-akisi/'));
    assert.ok(split.updatedRuleContent.includes('Play bildirimi (her zaman)'));
  });

  it('Splitter: project-prefixed generic slug, multi-module description, and technical guardrail preservation', () => {
    const ws = path.join(tempRoot, 'acme-proj');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'GEMINI.md'),
      [
        '# Acme — project rules',
        '',
        '## Architecture',
        '',
        '`src/api/server.ts`: HTTP gateway, session cookie verification, rate limiting, user role guards, and request validation middleware.',
        '`src/ui/app.ts`: single-page client entrypoint, tabular views, keyboard shortcuts, and state hydration without external runtime packages.',
        'When changing API payloads, you must not use deprecated v1 response envelopes or leave mismatched schema versions.',
        '`src/worker/runner.ts`: background job executor running in an isolated worker sandbox; it cannot import browser DOM modules and',
        '  you should never use blocking synchronous file loops inside the event handler.',
        '`src/db/store.ts`: SQLite persistence layer handling migrations, connection pragmas, and transactional batch writes for job records.',
        '`src/auth/tokens.ts`: short-lived token signing, key rotation checks, and audit logging for privileged administrative endpoints.',
        '`src/billing/ledger.ts`: deterministic invoice calculation, currency rounding, and idempotent settlement records for monthly cycles.',
        '`src/metrics/collector.ts`: lightweight in-memory counters and periodic snapshot aggregation for latency percentiles.',
        '',
      ].join('\n'),
    );

    const report = scanEnvironment({ workspaceRoot: ws, includeGlobal: false });
    const cand = report.splitCandidates.find((c) => c.slug === 'acme-architecture');
    assert.ok(cand, 'expected project-prefixed slug acme-architecture');
    assert.ok((cand.preservedAlwaysOnLines ?? 0) >= 2);
    assert.ok(cand.updatedRuleContent.includes('must not use'));
    assert.ok(cand.updatedRuleContent.includes('- you should never use'));
    assert.ok(cand.updatedRuleContent.includes('moved to skill `acme-architecture`'));

    const descLine = cand.skillMarkdown.split('\n').find((l) => l.startsWith('description:'));
    assert.ok(descLine);
    assert.ok(descLine.includes('src/api/server.ts'));
    assert.ok(descLine.includes('src/ui/app.ts'));
    assert.ok(descLine.includes('src/db/store.ts'));
    assert.ok(descLine.includes('src/auth/tokens.ts'));
  });
});
