export type AgentKind = 'antigravity' | 'claude' | 'cursor' | 'copilot' | 'mcp' | 'shared';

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
  | 'MCP_TOOL_COLLISION';

export interface Diagnostic {
  id: string;
  code: DiagnosticCode;
  severity: DiagnosticSeverity;
  title: string;
  message: string;
  filePath?: string;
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
  directiveCount: number;
  /** Tokens not loaded at startup because Claude Code tool search defers MCP schemas. */
  deferredMcpSavings?: number;
}

export interface AttentionMetrics {
  totalDirectives: number;
  fluffTokens: number;
  windowPct200k: number;
  estTurnsBeforeCompact: number;
}

export interface TelemetrySummary {
  sessionsScanned: number;
  itemHits: Record<string, number>;
}

export interface WorkspaceProfile {
  version: 1;
  preferredAgent?: AgentKind | 'all';
  maxStartupTokens?: number;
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
  profile?: WorkspaceProfile | null;
}
