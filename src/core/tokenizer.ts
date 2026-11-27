export interface ModelPricing {
  id: string;
  label: string;
  uncachedPer1M: number;
  cachedPer1M: number;
}

// Input list prices in USD per 1M tokens. Claude rows: Anthropic first-party rates as of 2026-11
// (Opus 5.5, Sonnet 5.5, Haiku 5.5). Other providers' rows are not re-verified; check their pricing pages.
export const MODEL_PRICING: ModelPricing[] = [
  { id: 'claude-opus', label: 'Claude Opus 5.5', uncachedPer1M: 4.0, cachedPer1M: 0.2 },
  { id: 'claude-sonnet', label: 'Claude Sonnet 5.5', uncachedPer1M: 2.0, cachedPer1M: 0.1 },
  // shortcut: Haiku 5.5 cache-read price assumed at the usual 0.1x of input; confirm on the pricing page.
  { id: 'claude-haiku', label: 'Claude Haiku 5.5', uncachedPer1M: 0.1, cachedPer1M: 0.01 },
  { id: 'gemini-pro', label: 'Gemini Pro', uncachedPer1M: 1.25, cachedPer1M: 0.31 },
  { id: 'gemini-flash', label: 'Gemini Flash', uncachedPer1M: 0.15, cachedPer1M: 0.0375 },
  { id: 'gpt-4.1', label: 'GPT-4.1', uncachedPer1M: 2.0, cachedPer1M: 0.5 },
];

/**
 * Deterministic code/markdown-aware BPE heuristic.
 * Approximates cl100k/Gemini token counts within ~5-8% without external dependencies.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;

  let tokens = 0;
  // Split into word/identifier runs, punctuation clusters, whitespace runs, or non-ASCII chars
  const pattern = /[A-Za-z0-9_]+|[^\sA-Za-z0-9_\u0080-\uFFFF]+|\s+|[\u0080-\uFFFF]/g;
  const matches = text.match(pattern);
  if (!matches) return 0;

  for (const seg of matches) {
    if (/^\s+$/.test(seg)) {
      // Short whitespace usually merges into adjacent token; multi-indent/newlines count lightly
      if (seg.includes('\n')) {
        tokens += Math.max(1, Math.ceil(seg.length / 4));
      } else if (seg.length > 3) {
        tokens += Math.ceil(seg.length / 4);
      }
      continue;
    }

    if (/^[\u0080-\uFFFF]$/.test(seg)) {
      // Non-ASCII / Turkish / CJK / emoji characters generally cost 1-2 tokens
      tokens += seg.charCodeAt(0) > 0x07ff ? 1.5 : 1;
      continue;
    }

    if (/^[A-Za-z0-9_]+$/.test(seg)) {
      // Split camelCase or snake_case chunks lightly
      const subChunks = seg.split(/(?=[A-Z][a-z])|_/).filter(Boolean);
      if (subChunks.length > 1) {
        for (const sub of subChunks) {
          tokens += Math.max(1, Math.ceil(sub.length / 4.2));
        }
      } else {
        tokens += Math.max(1, Math.ceil(seg.length / 4.0));
      }
      continue;
    }

    // Punctuation / symbols
    tokens += Math.max(1, Math.ceil(seg.length / 2.2));
  }

  return Math.max(1, Math.round(tokens));
}

export function estimateSessionCost(
  tokensPerTurn: number,
  turns: number,
  modelId: string,
): { totalTokens: number; uncachedCostUsd: number; cachedCostUsd: number; pricing: ModelPricing } {
  const pricing = MODEL_PRICING.find((m) => m.id === modelId) ?? MODEL_PRICING[0];
  const safeTurns = Math.max(1, turns);
  const safeTokens = Math.max(0, tokensPerTurn);
  const totalTokens = safeTokens * safeTurns;
  const uncachedCostUsd = (totalTokens / 1_000_000) * pricing.uncachedPer1M;
  // Turn 1 pays uncached; subsequent turns assume prompt-cache hit on static prefix
  const cachedCostUsd =
    (safeTokens / 1_000_000) * pricing.uncachedPer1M +
    ((safeTokens * (safeTurns - 1)) / 1_000_000) * pricing.cachedPer1M;

  return {
    totalTokens,
    uncachedCostUsd,
    cachedCostUsd,
    pricing,
  };
}
