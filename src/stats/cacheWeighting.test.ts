import { describe, it, expect } from "vitest";
import { blendedInputRate, realizedSavedTokens } from "./cacheWeighting.js";

describe("blendedInputRate", () => {
  it("returns undefined when there are no input tokens", () => {
    expect(blendedInputRate({ inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 })).toBeUndefined();
  });

  it("is 1.0 when every token is fresh input", () => {
    expect(blendedInputRate({ inputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 })).toBe(1);
  });

  it("is 0.1 when every token is a cache read", () => {
    expect(blendedInputRate({ inputTokens: 0, cacheReadTokens: 100, cacheCreateTokens: 0 })).toBeCloseTo(0.1);
  });

  it("blends the three classes by their relative price", () => {
    const rate = blendedInputRate({ inputTokens: 1, cacheReadTokens: 91, cacheCreateTokens: 8 });
    expect(rate).toBeCloseTo((1 * 1 + 91 * 0.1 + 8 * 1.25) / 100);
  });
});

describe("realizedSavedTokens", () => {
  it("discounts raw savings by the blended rate", () => {
    const totals = { inputTokens: 0, cacheReadTokens: 90, cacheCreateTokens: 10 };
    expect(realizedSavedTokens(1000, totals)).toBe(Math.round(1000 * (90 * 0.1 + 10 * 1.25) / 100));
  });

  it("returns undefined when the rate cannot be derived", () => {
    expect(realizedSavedTokens(1000, { inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 })).toBeUndefined();
  });
});
