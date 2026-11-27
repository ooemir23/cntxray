import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { estimateSessionCost, estimateTokens, MODEL_PRICING } from '../src/core/tokenizer.js';

describe('tokenizer', () => {
  it('returns 0 for empty string', () => {
    assert.equal(estimateTokens(''), 0);
  });

  it('estimates short English prose reasonably', () => {
    const tokens = estimateTokens('Always run unit tests before committing code.');
    assert.ok(tokens >= 7 && tokens <= 15, `expected 7..15, got ${tokens}`);
  });

  it('accounts for camelCase/snake_case code identifiers', () => {
    const code = 'function calculateStartupTokenOverhead(maxBudgetLimit) { return maxBudgetLimit * 30; }';
    const tokens = estimateTokens(code);
    assert.ok(tokens >= 14 && tokens <= 35, `expected 14..35, got ${tokens}`);
  });

  it('calculates cached and uncached session costs', () => {
    const est = estimateSessionCost(2000, 30, MODEL_PRICING[0].id);
    assert.equal(est.totalTokens, 60_000);
    assert.ok(est.uncachedCostUsd > est.cachedCostUsd);
    assert.ok(est.cachedCostUsd > 0);
  });
});
