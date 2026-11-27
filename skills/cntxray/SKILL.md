---
name: cntxray
description: Audit AI agent startup token tax, inspect live MCP tool schemas, detect context rot or stack mismatches, and split bloated rule files into on-demand skills. Use when the user asks why context is filling up, wants to measure token overhead, or wants to optimize AGENTS.md / CLAUDE.md / GEMINI.md / MCP configurations.
---

# CntXRay Context & Token Budget Auditor

Use CntXRay to measure what gets loaded into the AI context window before the first user turn and eliminate silent token waste.

## When to Use

- The user asks why their context window fills up quickly or why rules are being ignored.
- You want to inspect exact live MCP `tools/list` schema token costs.
- You want to split large always-on rule sections into progressive-disclosure `SKILL.md` modules.

## Workflows

1. **MCP Tools (Preferred when CntXRay MCP server is connected):**
   - Call `cntxray_scan` with `workspaceRoot` and optional `agentLens` (`antigravity`, `claude`, `cursor`, `copilot`) to get exact startup token breakdown, 200k window %, and top consumers.
   - Call `cntxray_audit` (pass `lang: "en"` or `"tr"`) to retrieve diagnostics (`STACK_MISMATCH`, `RULE_TRUNCATED`, `MCP_SCHEMA_BLOAT`, `INSTRUCTION_OVERLOAD`, `UNUSED_HIGH_COST_ITEM`, `SKILL_TRIGGER_COLLISION`) and split opportunities.
   - Call `cntxray_split_rule` with `candidateId` and `apply: true` only after confirming with the user.

2. **CLI Fallback:**
   - Terminal summary: `npx cntxray .` (or `npx cntxray . --lang tr --agent claude`)
   - Machine-readable JSON: `npx cntxray . --json`
   - Interactive dashboard: `npx cntxray ui .`
