export interface InputTokenTotals {
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

const CACHE_READ_RATE = 0.1;
const CACHE_CREATE_RATE = 1.25;
const FRESH_INPUT_RATE = 1;

export function blendedInputRate(totals: InputTokenTotals): number | undefined {
  const total = totals.inputTokens + totals.cacheReadTokens + totals.cacheCreateTokens;
  if (total <= 0) return undefined;
  const weighted =
    totals.cacheReadTokens * CACHE_READ_RATE +
    totals.cacheCreateTokens * CACHE_CREATE_RATE +
    totals.inputTokens * FRESH_INPUT_RATE;
  return weighted / total;
}

export function realizedSavedTokens(
  rawSavedTokens: number,
  totals: InputTokenTotals,
): number | undefined {
  const rate = blendedInputRate(totals);
  if (rate === undefined) return undefined;
  return Math.round(rawSavedTokens * rate);
}
