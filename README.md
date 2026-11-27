# CntXRay (`cntxray`)

> **AI Context DevTools for Coding Agents.**  
> Inspect live MCP schemas, measure startup token tax & attention load across **Antigravity**, **Claude Code**, **Cursor**, **GitHub Copilot**, and **MCP servers**, catch silent truncation & context rot, and split bloated rules into progressive-disclosure skills — locally and with **zero runtime dependencies**.

---

## Key Features

- **Active Agent Lens & Multi-Agent X-Ray**: Switch between `All`, `Antigravity`, `Claude`, `Cursor`, and `Copilot` lenses to see the exact context chain loaded by each agent, including `CLAUDE.md` `@import` chains and subdirectory lazy-scoped rules.
- **Live MCP Schema Introspection**: Probes local stdio MCP servers via JSON-RPC (`initialize` + `tools/list`) to measure exact tool schema token weights instead of guessing.
- **Attention Budget & Local Telemetry**: Tracks 200k context window percentage, estimated turns before auto-compact, strict directive density (`INSTRUCTION_OVERLOAD`), zero-signal boilerplate (`ZERO_SIGNAL_FLUFF`), silent 24 KB rule truncation (`RULE_TRUNCATED`), and unused high-cost items across recent local `.jsonl` session logs (`~/.claude/projects`, `~/.gemini/antigravity/brain`).
- **Skill Routing Linter & Agent-Aware Splitter**: Flags weak `SKILL.md` descriptions and keyword trigger collisions, and splits bloated `##` rule sections cleanly into `.claude/skills/` or `.agents/skills/`.
- **Built-in MCP Server & Plugin (`cntxray mcp`)**: Exposes `cntxray_scan`, `cntxray_audit`, `cntxray_split_rule`, and `cntxray_save_profile` over stdio so agents can inspect and optimize their own context.
- **Extensible i18n (`en` / `tr`)**: Primary English UI and CLI output with full Turkish (`tr`) support and a pluggable `registerLocale()` registry.

---

## Quick Start

```bash
npm install
npm run build

# Scan current directory + global agent configs
node dist/src/cli.js .

# Turkish output + specific agent lens
node dist/src/cli.js . --lang tr --agent claude

# Launch interactive Context & Token Inspector Web UI
node dist/src/cli.js ui .

# Run CntXRay as a stdio MCP server
node dist/src/cli.js mcp .

# CI budget gate (honors --max-tokens or .cntxray.json)
node dist/src/cli.js . --ci --max-tokens 3000
```

### CLI Options

| Flag | Description |
| :--- | :--- |
| `ui`, `--ui` | Start the local interactive Web UI (`127.0.0.1:4317`) |
| `mcp` | Start CntXRay as a stdio MCP server (`cntxray_scan`, `cntxray_audit`, `cntxray_split_rule`, `cntxray_save_profile`) |
| `--lang <code>` | Output language (`en` default, `tr` Turkish) |
| `--agent <lens>` | Filter terminal report by agent lens (`all`, `antigravity`, `claude`, `cursor`, `copilot`) |
| `--no-mcp-probe` | Skip live stdio MCP `tools/list` introspection |
| `--trust-workspace` | Also spawn MCP servers declared inside the workspace (`.mcp.json`, `.agents/mcp_config.json`, workspace plugins). Off by default so scanning a cloned repo never runs its commands; don't use it on untrusted repos or on PR builds in CI |
| `--port <n>` | Custom UI server port (auto-falls back if busy) |
| `--no-open` | Start UI server without launching the browser |
| `--json` | Print full `ScanReport` JSON |
| `--html <file>` | Write standalone offline HTML report |
| `--ci` | Print GitHub-ready Markdown summary and fail on errors/budget overflow |
| `--max-tokens <n>` | Max startup tokens/turn allowed in `--ci` mode |
| `--turns <n>` | Session turn multiplier for cost projections (default: `30`) |
| `--no-global` | Scan only the target workspace |

---

## Development & Tests

```bash
npm run build
npm test
```

## License

MIT
