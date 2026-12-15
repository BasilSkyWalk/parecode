// Turns results.jsonl records into a markdown table: parecode on vs off,
// per task and model, with means and the on-vs-off change.

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const pct = (on, off) => {
  if (on == null || off == null || off === 0) return "n/a";
  const p = Math.round((on / off - 1) * 100);
  return p === 0 ? "0%" : `${p < 0 ? "−" : "+"}${Math.abs(p)}%`;
};
const usd = (x) => (x == null ? "n/a" : `$${x.toFixed(3)}`);
const num = (x, d = 1) => (x == null ? "n/a" : x.toFixed(d));
const tokens = (r) => (r.usage ? r.usage.input + r.usage.cacheRead + r.usage.cacheWrite + r.usage.output : null);

function armStats(rows) {
  const ok = rows.filter((r) => !r.isError && r.costUsd != null);
  return {
    n: rows.length,
    pass: rows.filter((r) => r.check?.pass).length,
    cost: mean(ok.map((r) => r.costUsd)),
    costMedian: median(ok.map((r) => r.costUsd)),
    turns: mean(ok.map((r) => r.turns).filter((x) => x != null)),
    tokens: mean(ok.map(tokens).filter((x) => x != null)),
    secs: mean(ok.map((r) => r.durationMs / 1000)),
    parecodeCalls: mean(rows.map((r) => r.parecodeCalls ?? 0)),
  };
}

export function summarize(records) {
  const groups = new Map();
  for (const r of records) {
    const key = `${r.task}\u0000${r.model}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const lines = [
    "# parecode A/B results",
    "",
    "| task | model | arm | runs | passed | mean cost | median cost | mean turns | mean tokens | mean time (s) | parecode calls |",
    "|---|---|---|--:|--:|--:|--:|--:|--:|--:|--:|",
  ];
  const deltas = [];
  for (const [key, rows] of groups) {
    const [task, model] = key.split("\u0000");
    const on = armStats(rows.filter((r) => r.arm === "on"));
    const off = armStats(rows.filter((r) => r.arm === "off"));
    for (const [arm, s] of [["on", on], ["off", off]]) {
      if (!s.n) continue;
      lines.push(`| ${task} | ${model} | ${arm} | ${s.n} | ${s.pass}/${s.n} | ${usd(s.cost)} | ${usd(s.costMedian)} | ${num(s.turns)} | ${s.tokens == null ? "n/a" : Math.round(s.tokens).toLocaleString("en-US")} | ${num(s.secs, 0)} | ${num(s.parecodeCalls)} |`);
    }
    if (on.n && off.n) deltas.push(`- **${task}, ${model}:** cost ${pct(on.cost, off.cost)}, turns ${pct(on.turns, off.turns)}, tokens ${pct(on.tokens, off.tokens)}, time ${pct(on.secs, off.secs)} (parecode on vs off).`);
  }
  lines.push("", "## Change with parecode on", "", ...(deltas.length ? deltas : ["- Need both arms to compare."]), "");
  lines.push("Cost and turns come from Claude Code's own result record for each session. Runs that ended in an error are left out of the means but still count as not passed.", "");
  return lines.join("\n");
}
