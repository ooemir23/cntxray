export type AgentKind =
  | 'antigravity'
  | 'claude'
  | 'cursor'
  | 'copilot'
  | 'codex'
  | 'gemini'
  | 'windsurf'
  | 'cline'
  | 'mcp'
  | 'shared';

export type ItemCategory = 'plugin' | 'rule' | 'skill' | 'mcp' | 'hook';

export type ScopeKind = 'global' | 'workspace';

export interface McpToolInfo {
  name: string;
  tokens: number;
  descriptionLength: number;
  /** Tool set _meta["anthropic/alwaysLoad"]: true, so Claude Code loads it upfront even with tool search. */
  alwaysLoad?: boolean;
}

export interface ContextItemMeta {
  pluginDir?: string;
  skillCount?: number;
  ruleCount?: number;
  mcpCount?: number;
  alwaysApply?: boolean;
  conditional?: boolean;
  scopedSubdir?: boolean;
  description?: string;
  customLink?: string;
  globs?: string;
  estimated?: boolean;
  truncatedBytes?: number;
  truncatedLines?: number;
  imports?: string[];
  missingImports?: string[];
  imperativeCount?: number;
  fluffCount?: number;
  fluffTokens?: number;
  mcpTools?: McpToolInfo[];
  probed?: boolean;
  probeError?: string;
  sessionHits?: number;
  /** Hook events (SessionStart, UserPromptSubmit) a plugin uses that can inject context. */
  contextHooks?: string[];
  /** Per-lens startup cost when an agent caps or expands this file differently (e.g. Antigravity 24 KB, Codex 32 KiB, Gemini @imports). */
  lensTokenOverrides?: Record<string, number>;
  /** Which lens's cap truncated this file (absent = the owning agent's own cap). */
  truncatedLens?: string;
  truncatedCapBytes?: number;
  /** Why the owning agent silently skips this file. */
  ignoredReason?: string;
  /** Gemini CLI reads this file via context.fileName. */
  geminiContext?: boolean;
  /** Tokens this plugin's hooks injected in the latest measured session. */
  measuredHookTokens?: number;
  /** Raw MCP server key from the config file. */
  serverName?: string;
  /** Server-level Claude Code alwaysLoad from the MCP config entry. */
  alwaysLoad?: boolean;
  /** Startup cost when Claude Code tool search defers this server's schemas (names only). */
  deferredTokens?: number;
}

export interface ContextItem {
  id: string;
  name: string;
  agent: AgentKind;
  category: ItemCategory;
  scope: ScopeKind;
  path: string;
  enabled: boolean;
  startupTokens: number;
  lazyTokens: number;
  bytes: number;
  lines: number;
  domainTags: string[];
  meta?: ContextItemMeta;
  /** Agent lenses (besides 'all') whose context includes this item. */
  lenses?: string[];
  /** Per-lens startup cost when it differs from startupTokens (e.g. Claude tool search). */
  lensStartupTokens?: Record<string, number>;
}

export type DiagnosticSeverity = 'error' | 'warn' | 'info';

export type DiagnosticCode =
  | 'STACK_MISMATCH'
  | 'MISSING_RECOMMENDED_PLUGIN'
  | 'BLOATED_RULE_FILE'
  | 'DEAD_FILE_REFERENCE'
  | 'DEAD_SCRIPT_REFERENCE'
  | 'CROSS_AGENT_CONFLICT'
  | 'DUPLICATE_RULE_CONTENT'
  | 'RULE_TRUNCATED'
  | 'MCP_SCHEMA_BLOAT'
  | 'INSTRUCTION_OVERLOAD'
  | 'ZERO_SIGNAL_FLUFF'
  | 'WEAK_SKILL_DESCRIPTION'
  | 'SKILL_TRIGGER_COLLISION'
  | 'UNUSED_HIGH_COST_ITEM'
  | 'SECRET_IN_CONTEXT'
  | 'MALFORMED_CONFIG'
  | 'MCP_TOOL_COLLISION'
  | 'RULE_CONFLICT'
  | 'VOLATILE_RULE_CONTENT'
  | 'CACHE_HIT_LOW'
  | 'RULE_IGNORED'
  | 'RULE_BUDGET_EXCEEDED';

export interface Diagnostic {
  id: string;
  code: DiagnosticCode;
  severity: DiagnosticSeverity;
  title: string;
  message: string;
  filePath?: string;
  /** 1-based line in filePath, when the finding points at one. */
  line?: number;
  /** Lenses this finding concerns; when absent it is derived from the item at filePath. */
  lenses?: string[];
  estimatedSavingsPerTurn?: number;
  suggestion?: string;
  actionHint?: string;
  params?: Record<string, string | number>;
}

export interface SplitCandidate {
  id: string;
  sourcePath: string;
  sourceRelativePath: string;
  targetSkillPath: string;
  targetSkillRelativePath: string;
  heading: string;
  slug: string;
  sectionLines: number;
  beforeTokens: number;
  afterTokens: number;
  savedPerTurn: number;
  saved30Turns: number;
  skillMarkdown: string;
  updatedRuleContent: string;
  preservedAlwaysOnLines?: number;
  hasMandatoryWarning?: boolean;
}

export interface StackProfile {
  detected: string[];
  signals: Record<string, string[]>;
}

export interface AgentLensSummary {
  agent: AgentKind | 'all';
  startupTokens: number;
  lazyTokens: number;
  activeCount: number;
  windowPct200k: number;
  /** Startup tokens as % of the configured context window. */
  windowPct: number;
  directiveCount: number;
  /** Tokens not loaded at startup because Claude Code tool search defers MCP schemas. */
  deferredMcpSavings?: number;
}

export interface AttentionMetrics {
  totalDirectives: number;
  fluffTokens: number;
  windowPct200k: number;
  windowPct: number;
  windowTokens: number;
  estTurnsBeforeCompact: number;
}

/** API-reported numbers read from the agent's own session transcripts for this workspace. */
export interface MeasuredUsage {
  agent: 'claude';
  sessions: number;
  /** Median full prompt size (input + cache write + cache read) of the first API call per session. */
  medianTurn1Tokens: number;
  /** cache_read / all prompt tokens across every call in the scanned sessions. */
  cacheHitRatio: number;
  models: string[];
  /** Normalized MCP server name -> number of sessions that called at least one of its tools. */
  mcpServerSessions: Record<string, number>;
  /** Newest session's turn-1 prompt minus everything itemized in firstTurnBreakdown (first message, framing, estimate error). */
  unexplainedTokens?: number;
  /** Newest session only: what the agent injected before its first reply, largest first. */
  firstTurnBreakdown?: InjectedContextSource[];
}

/** One piece of context the agent injected before its first reply, read from its transcript. */
export interface InjectedContextSource {
  kind:
    | 'system-prompt'
    | 'tool-schemas'
    | 'instructions'
    | 'hook'
    | 'skills'
    | 'agents'
    | 'deferred-tools'
    | 'mcp-instructions';
  label: string;
  tokens: number;
  /** Plugin a hook's output was attributed to (by name match). */
  owner?: string;
}

export interface TelemetrySummary {
  sessionsScanned: number;
  itemHits: Record<string, number>;
}

export interface WorkspaceProfile {
  version: 1;
  preferredAgent?: AgentKind | 'all';
  maxStartupTokens?: number;
  /** Context window for % and compaction math, e.g. 1000000 for 1M-context models. */
  contextWindow?: number;
  /** Per-lens startup budgets for --ci, e.g. { "claude": 4000, "cursor": 2500 }. */
  budgets?: Record<string, number>;
  disabledItemIds?: string[];
  updatedAt: string;
}

export interface ScanSummary {
  activeStartupTokens: number;
  disabledSavedTokens: number;
  lazyOnDemandTokens: number;
  activeCount: number;
  disabledCount: number;
  byAgent: Record<string, number>;
  byCategory: Record<string, number>;
  healthScore: number;
  grade: string;
}

export interface SplitBackupInfo {
  slug: string;
  sourceRelativePath: string;
  targetSkillRelativePath: string;
  createdAt: string;
}

export interface ScanReport {
  scannedAt: string;
  workspaceRoot: string;
  includeGlobal: boolean;
  stack: StackProfile;
  items: ContextItem[];
  summary: ScanSummary;
  diagnostics: Diagnostic[];
  splitCandidates: SplitCandidate[];
  splitBackups?: SplitBackupInfo[];
  agentLenses: Record<string, AgentLensSummary>;
  attention: AttentionMetrics;
  telemetry: TelemetrySummary;
  measured?: MeasuredUsage;
  windowTokens?: number;
  profile?: WorkspaceProfile | null;
}
