import * as path from "node:path";
import envPaths from "env-paths";
import { loadRollupWithInflight } from "../stats/tracker.js";
import { runRetroactiveScan } from "../stats/retroactiveScan.js";
import { summarizeAllSessionTokens } from "../stats/sessionTokens.js";
import { blendedInputRate } from "../stats/cacheWeighting.js";

const UPPER_BOUND_OVERESTIMATE_FACTOR = 3;

export async function statsCommand(args: string[]) {
  let sinceStr = "7d";
  let outputJson = false;
  let retroactive = false;
  let writeSnapshot = false;
  let includeContent = false;
  let showUpperBound = false;

  const durationPattern = /^(\d+)(d|h|m|s)$/;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--since" && i + 1 < args.length) {
      sinceStr = args[i + 1];
      i++;
    } else if (args[i] === "--json") {
      outputJson = true;
    } else if (args[i] === "--retroactive") {
      retroactive = true;
    } else if (args[i] === "--write-snapshot") {
      writeSnapshot = true;
    } else if (args[i] === "--include-content") {
      includeContent = true;
    } else if (args[i] === "--upper-bound") {
      showUpperBound = true;
    } else if (durationPattern.test(args[i])) {
      sinceStr = args[i];
    }
  }

  if (retroactive && !args.includes("--since")) {
    sinceStr = "30d";
  }

  const match = sinceStr.match(/^(\d+)(d|h|m|s)$/);
  if (!match) {
    process.stderr.write(`Invalid --since value: ${sinceStr}. Use format like '7d', '24h', '30m', or '90s'.\n`);
    process.exit(1);
  }

  const value = parseInt(match[1], 10);
  const unit = match[2];
  const unitMs: Record<string, number> = {
    d: 24 * 60 * 60 * 1000,
    h: 60 * 60 * 1000,
    m: 60 * 1000,
    s: 1000,
  };
  const ms = value * unitMs[unit];
  const cutoff = Date.now() - ms;

  let totalSessions = 0;
  let sessionsWithSavings = -1;
  let totalCalls = 0;
  let totalCallsBatched = 0;
  let totalEstimatedTokensSaved = 0;
  let totalWindowsDedupedAcrossCalls = 0;
  let totalSpillsUnconsumed = 0;

  const dataDir = process.env.PARECODE_DATA_DIR || envPaths("parecode").data;

  if (retroactive) {
    if (includeContent) {
      process.stderr.write("WARNING: --include-content passed. File contents and tool results will be read into memory.\n");
    }
    const retroResult = await runRetroactiveScan(
      cutoff,
      writeSnapshot ? path.join(dataDir, "retroactive") : undefined,
      includeContent
    );
    totalSessions = retroResult.sessions;
    totalCalls = retroResult.toolCalls;
    totalCallsBatched = retroResult.callsBatched;
    totalEstimatedTokensSaved = retroResult.estimatedTokensSaved;
    totalWindowsDedupedAcrossCalls = retroResult.windowsDedupedAcrossCalls || 0;
    totalSpillsUnconsumed = retroResult.spillsUnconsumed || 0;
  } else {
    const sessionDir = path.join(dataDir, "sessions");

    const { rollup } = await loadRollupWithInflight(sessionDir);

    const filtered = rollup.filter((s) => new Date(s.startTime).getTime() >= cutoff);

    totalSessions = filtered.length;
    sessionsWithSavings = 0;
    for (const s of filtered) {
      totalCalls += s.totalCalls || 0;
      totalCallsBatched += s.totalCallsBatched || 0;
      totalEstimatedTokensSaved += s.totalEstimatedTokensSaved || 0;
      totalWindowsDedupedAcrossCalls += s.totalWindowsDedupedAcrossCalls || 0;
      totalSpillsUnconsumed += s.totalSpillsUnconsumed || 0;
      if ((s.totalEstimatedTokensSaved || 0) > 0) sessionsWithSavings += 1;
    }
  }

  const tokensSavedLowerBound = Math.round(totalEstimatedTokensSaved / UPPER_BOUND_OVERESTIMATE_FACTOR);
  const tokensSavedShown = showUpperBound ? totalEstimatedTokensSaved : tokensSavedLowerBound;
  const tokensSavedLabel = showUpperBound ? "Tokens saved (upper-bound est):" : "Tokens saved (lower-bound est):";

  const tokenTotals = await summarizeAllSessionTokens(cutoff).then((t) => t.totals).catch(() => undefined);
  const cacheRate = tokenTotals ? blendedInputRate(tokenTotals) : undefined;
  const tokensSavedRealized = cacheRate === undefined ? undefined : Math.round(tokensSavedLowerBound * cacheRate);

  if (outputJson) {
    process.stdout.write(JSON.stringify({
      sessions: totalSessions,
      ...(sessionsWithSavings >= 0 ? { sessionsWithSavings } : {}),
      toolCalls: totalCalls,
      callsBatched: totalCallsBatched,
      estimatedTokensSavedLowerBound: tokensSavedLowerBound,
      estimatedTokensSavedUpperBound: totalEstimatedTokensSaved,
      ...(tokensSavedRealized !== undefined ? { estimatedTokensSavedRealized: tokensSavedRealized, blendedInputRate: cacheRate } : {}),
      windowsDedupedAcrossCalls: totalWindowsDedupedAcrossCalls,
      spillsUnconsumed: totalSpillsUnconsumed,
      since: sinceStr,
      ...(retroactive ? { retroactive: true } : {})
    }, null, 2) + "\n");
  } else {
    process.stdout.write(`Parecode — last ${sinceStr}${retroactive ? " (retroactive scan)" : ""}\n`);
    process.stdout.write(`─────────────────────\n`);
    process.stdout.write(`Sessions:                    ${totalSessions.toLocaleString().padStart(6)}\n`);
    if (sessionsWithSavings >= 0) {
      process.stdout.write(`Sessions (with savings):     ${sessionsWithSavings.toLocaleString().padStart(6)}\n`);
    }
    process.stdout.write(`Tool calls:                  ${totalCalls.toLocaleString().padStart(6)}\n`);
    process.stdout.write(`Calls batched (est):         ${totalCallsBatched.toLocaleString().padStart(6)}\n`);
    process.stdout.write(`Windows deduped:             ${retroactive ? "   N/A" : totalWindowsDedupedAcrossCalls.toLocaleString().padStart(6)}\n`);
    process.stdout.write(`Spills unconsumed:           ${retroactive ? "   N/A" : totalSpillsUnconsumed.toLocaleString().padStart(6)}\n`);
    process.stdout.write(`${tokensSavedLabel.padEnd(29)}${tokensSavedShown.toLocaleString().padStart(6)}\n`);
    if (tokensSavedRealized !== undefined) {
      process.stdout.write(`Tokens saved (cache-adjusted): ${tokensSavedRealized.toLocaleString().padStart(4)}\n`);
    }
    if (!showUpperBound) {
      process.stdout.write(`\n* Lower-bound assumes a realistic baseline (model would do targeted reads,\n`);
      process.stdout.write(`  not full-file reads). Pass --upper-bound for the naive "Read every matched\n`);
      process.stdout.write(`  file in full" counterfactual (~${UPPER_BOUND_OVERESTIMATE_FACTOR}× larger).\n`);
    }
    if (tokensSavedRealized !== undefined) {
      process.stdout.write(`* Cache-adjusted weights the lower-bound by your real input mix\n`);
      process.stdout.write(`  (${Math.round((cacheRate as number) * 100)}% of an uncached token), since most context is served from cache.\n`);
    }
    if (retroactive) {
      process.stdout.write(`* Retroactive savings are estimated, not measured.\n`);
    }
  }
}
