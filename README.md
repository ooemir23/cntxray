# CntXRay (`cntxray`)

> **AI Context DevTools for Coding Agents.**  
> See what your coding agent really loads before your first prompt — across **Claude Code**, **Cursor**, **GitHub Copilot**, **Codex**, **Gemini CLI**, **Antigravity**, **Windsurf**, **Cline** and **MCP servers** — measured against the agent's own session transcripts, gated in CI, and fixed with reversible rule → skill splits. Local, read-only by default, **zero runtime dependencies**.

---

## Key Features

- **Measured, not guessed (Claude Code)**: Reads this workspace's own Claude Code transcripts (read-only) for API-reported numbers: median turn-1 prompt size, real prompt-cache hit ratio, and exactly which MCP servers were called. Shows what the agent injected before its first reply — built-in tool schemas, system prompt, CLAUDE.md/memory files, each `SessionStart` hook (attributed to its plugin), skill listing, MCP server instructions, deferred tool names — and projects session cost from the measured prompt, not only from your config.
- **Agent lenses**: `all`, `claude`, `cursor`, `copilot`, `codex`, `gemini`, `antigravity`, `windsurf`, `cline`. Each lens follows that agent's documented loading rules: Claude's `CLAUDE.md`/`CLAUDE.local.md`/`.claude/rules` (with `paths:`), ancestor files, auto-memory and AGENTS.md fallback; Cursor `.mdc` modes; Copilot `applyTo` instructions; Codex's 32 KiB AGENTS.md cap; Gemini CLI `@imports` and `context.fileName`; Antigravity's 24 KB cap, trigger rules and 20k budget; Windsurf/Devin trigger modes and char caps; Cline `.clinerules`/`.cline/rules`. Per-lens caps are applied per lens, so the same AGENTS.md can cost differently for each agent.
- **Claude Code aware**: installed plugins (`enabledPlugins`, skills/commands/agents descriptions, context-injecting hooks, plugin MCP servers), `~/.claude.json` user/local MCP servers, and MCP tool search (`ENABLE_TOOL_SEARCH`, `alwaysLoad`): deferred schemas count as tool names only.
- **Live MCP schema introspection**: Probes stdio MCP servers (`initialize` + `tools/list`) for exact tool schema weights. Servers declared inside a workspace are **never** started unless you pass `--trust-workspace`.
- **Findings no one else reports**: `RULE_IGNORED` (rule files an agent silently skips: Cursor `.md`, Antigravity rules without a valid trigger), `RULE_BUDGET_EXCEEDED` (Antigravity's 20k rule budget), `RULE_CONFLICT` (rule files loaded together that contradict each other: package manager, test runner, quotes, semicolons, indentation, reply language), `VOLATILE_RULE_CONTENT` (dates/status lines that churn the prompt cache), `CACHE_HIT_LOW` (from real transcripts), `CROSS_AGENT_CONFLICT` (different agents told different conventions), plus `RULE_TRUNCATED`, `INSTRUCTION_OVERLOAD`, `ZERO_SIGNAL_FLUFF`, `SKILL_TRIGGER_COLLISION`, `MCP_TOOL_COLLISION`, `SECRET_IN_CONTEXT`, `STACK_MISMATCH`, `UNUSED_HIGH_COST_ITEM` and more.
- **Context regression gate for PRs**: `--baseline` compares against the PR base and `--max-increase` fails the build when a PR bloats agent context; the bundled GitHub Action posts one sticky PR comment with the per-item delta (renames shown as one row), annotates the offending rule lines (`--annotations`), and only fails on findings the PR introduces. Per-lens budgets live in `.cntxray.json` (`"budgets": { "claude": 4000 }`).
- **Reversible rule → skill splitter**: Moves bloated `##` sections into `.claude/skills/` or `.agents/skills/`; revert refuses to overwrite edits made after the split.
- **Web UI, MCP server, i18n**: `cntxray ui` dashboard, `cntxray mcp` (`cntxray_scan`, `cntxray_audit`, `cntxray_split_rule`, `cntxray_save_profile`) so agents can audit their own context, English and Turkish output.

---

## Quick Start

Requires Node.js 20+. No runtime dependencies.

**Install the `cntxray` command straight from GitHub** (builds on install):

```bash
npm install -g github:ooemir23/cntxray
cntxray .                      # run inside any project
```

**Or run once without installing:**

```bash
npx github:ooemir23/cntxray .
```

**Or clone it (or double-click `CntXRay.bat` on Windows):**

```bash
git clone https://github.com/ooemir23/cntxray.git
cd cntxray
npm install                    # also builds dist/
node dist/src/cli.js /path/to/your/project
```

Common runs (`cntxray` = `node dist/src/cli.js` if you cloned):

```bash
cntxray .                              # all agents, this folder + your global agent configs
cntxray . --agent claude --lang tr     # one agent's view, Turkish output
cntxray ui .                           # interactive dashboard in the browser
cntxray . --no-mcp-probe               # faster: don't start any MCP server
cntxray mcp .                          # run as an MCP server inside your agent
cntxray . --ci --max-tokens 3000       # CI budget gate
```

### CLI Options

| Flag | Description |
| :--- | :--- |
| `ui`, `--ui` | Start the local interactive Web UI (`127.0.0.1:4317`) |
| `mcp` | Start CntXRay as a stdio MCP server (`cntxray_scan`, `cntxray_audit`, `cntxray_split_rule`, `cntxray_save_profile`) |
| `--lang <code>` | Output language (`en` default, `tr` Turkish) |
| `--agent <lens>` | Agent lens for the report and CI budget (`all`, `claude`, `cursor`, `copilot`, `codex`, `gemini`, `antigravity`, `windsurf`, `cline`) |
| `--no-mcp-probe` | Skip live stdio MCP `tools/list` introspection |
| `--trust-workspace` | Also spawn MCP servers declared inside the workspace (`.mcp.json`, `.agents/mcp_config.json`, workspace plugins). Off by default so scanning a cloned repo never runs its commands; don't use it on untrusted repos or on PR builds in CI |
| `--port <n>` | Custom UI server port (auto-falls back if busy) |
| `--no-open` | Start UI server without launching the browser |
| `--json` | Print full `ScanReport` JSON |
| `--html <file>` | Write standalone offline HTML report |
| `--ci` | Print GitHub-ready Markdown summary and fail on errors/budget overflow |
| `--max-tokens <n>` | Max startup tokens/turn allowed in `--ci` mode |
| `--turns <n>` | Session turn multiplier for cost projections (default: `30`) |
| `--window <n>` | Context window for % and compaction math (`200k`, `1m`; default `200k`, or `contextWindow` in `.cntxray.json`) |
| `--baseline <file>` | Compare against an earlier `--json` report (e.g. scanned on the PR base) |
| `--max-increase <n>` | With `--ci --baseline`: fail when startup tokens/turn grow by more than `n` |
| `--no-global` | Scan only the target workspace |

---

Exit codes: `0` pass · `1` budget exceeded or (with `--baseline`) new error findings · `2` invalid arguments or the tool could not run.

## GitHub Action

```yaml
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  context-budget:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ooemir23/cntxray@main
        with:
          agent: claude
          max-increase: 500   # fail if the PR adds >500 startup tokens/turn
```

The action scans the PR base and head (no MCP probing, so PR code never runs), writes the report to the job summary, and keeps one PR comment up to date.

## Privacy

Everything runs locally. Transcript reading is read-only and limited to this workspace's Claude Code project folder plus a substring scan of recent sessions for unused-item detection; nothing is sent anywhere. `--no-global` skips home-directory configs and transcripts entirely.

## Development & Tests

```bash
npm run build
npm test
```

## License

MIT
