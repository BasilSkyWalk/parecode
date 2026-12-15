#!/usr/bin/env node
// A/B benchmark: the same Claude Code task with parecode on vs off.
//
// Each run gets a fresh copy of a pinned public repo, runs `claude -p` headless,
// records cost, turns, tokens and tool calls from the stream-json output, then
// checks the edit was actually made (every call site carries the new argument).
//
// Usage: see harness/ab/README.md. Needs Node 20+, git, a signed-in `claude`,
// and `npm run build` (the "on" arm runs this checkout's dist/, not a global install).

import { spawn, execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCallSites } from "./verify.mjs";
import { summarize } from "./summarize.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const DIST_CLI = path.join(ROOT, "dist", "cli", "index.js");

function parseArgs(argv) {
  const opts = {
    models: [],
    runs: 3,
    tasks: [],
    arms: ["on", "off"],
    claudeBin: "claude",
    out: path.join(HERE, "results"),
    maxBudgetUsd: 5,
    keep: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--model") opts.models.push(next());
    else if (a === "--runs") opts.runs = Number(next());
    else if (a === "--task") opts.tasks.push(next());
    else if (a === "--arms") opts.arms = next().split(",");
    else if (a === "--claude-bin") opts.claudeBin = next();
    else if (a === "--out") opts.out = path.resolve(next());
    else if (a === "--max-budget-usd") opts.maxBudgetUsd = Number(next());
    else if (a === "--keep") opts.keep = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--help" || a === "-h") {
      console.log("node harness/ab/run.mjs --model <id> [--model <id>] [--runs 3] [--task <id>] [--arms on,off] [--max-budget-usd 5] [--out dir] [--keep] [--dry-run]");
      process.exit(0);
    } else throw new Error(`Unknown option: ${a}`);
  }
  if (opts.models.length === 0) opts.models.push("claude-sonnet-5-5");
  if (!Number.isInteger(opts.runs) || opts.runs < 1) throw new Error("--runs must be a positive integer");
  for (const arm of opts.arms) if (arm !== "on" && arm !== "off") throw new Error(`Unknown arm: ${arm}`);
  return opts;
}

async function ensureRepo(task, cacheDir) {
  const dir = path.join(cacheDir, task.id);
  if (existsSync(path.join(dir, ".git"))) return dir;
  await fs.mkdir(dir, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "inherit" });
  console.log(`Fetching ${task.repo} @ ${task.commit.slice(0, 12)} ...`);
  git("init", "-q");
  git("remote", "add", "origin", task.repo);
  git("fetch", "-q", "--depth", "1", "origin", task.commit);
  git("checkout", "-q", "FETCH_HEAD");
  return dir;
}

async function freshCopy(src) {
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), "parecode-ab-"));
  await fs.cp(src, dest, { recursive: true });
  return dest;
}

// Mirrors what `parecode init` installs: MCP server, SessionStart directive and
// the PreToolUse redirects. The explore plugin is left out (it changes which
// model does the searching, which would muddy a cost comparison).
async function writeArmConfig(arm, workDir) {
  const cfgDir = path.join(workDir, ".parecode-ab");
  await fs.mkdir(cfgDir, { recursive: true });
  const mcpPath = path.join(cfgDir, "mcp.json");
  const settingsPath = path.join(cfgDir, "settings.json");
  // Forward slashes and plain double quotes work in bash, Git Bash and cmd alike.
  const q = (p) => `"${p.replace(/\\/g, "/")}"`;
  const node = q(process.execPath);
  const cli = q(DIST_CLI);
  if (arm === "on") {
    await fs.writeFile(mcpPath, JSON.stringify({
      mcpServers: { parecode: { command: process.execPath, args: [DIST_CLI, "serve"] } },
    }, null, 2));
    const pre = (matcher) => ({ matcher, hooks: [{ type: "command", command: `${node} ${cli} hook pre-tool-use` }] });
    await fs.writeFile(settingsPath, JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: `${node} ${cli} hook session-start` }] }],
        PreToolUse: [pre("Grep"), pre("Glob"), pre("Bash")],
      },
    }, null, 2));
  } else {
    await fs.writeFile(mcpPath, JSON.stringify({ mcpServers: {} }));
    await fs.writeFile(settingsPath, JSON.stringify({}));
  }
  // Keep the config folder out of the agent's searches.
  await fs.appendFile(path.join(workDir, ".git", "info", "exclude"), "\n.parecode-ab/\n");
  return { mcpPath, settingsPath };
}

function runClaude(opts, model, prompt, workDir, cfg) {
  const args = [
    "-p", prompt,
    "--model", model,
    "--output-format", "stream-json",
    "--verbose",
    "--permission-mode", "bypassPermissions",
    "--setting-sources", "project",
    "--settings", cfg.settingsPath,
    "--strict-mcp-config",
    "--mcp-config", cfg.mcpPath,
    "--no-session-persistence",
    "--max-budget-usd", String(opts.maxBudgetUsd),
  ];
  return new Promise((resolve, reject) => {
    // On Windows an npm-installed `claude` is a .cmd shim, which only starts through a shell.
    const win = process.platform === "win32";
    const child = win
      ? spawn([opts.claudeBin, ...args].map((a) => `"${a.replace(/"/g, '\\"')}"`).join(" "), { cwd: workDir, stdio: ["ignore", "pipe", "pipe"], shell: true })
      : spawn(opts.claudeBin, args, { cwd: workDir, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function parseStream(stdout) {
  const toolCalls = {};
  let result = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === "assistant" && Array.isArray(msg.message?.content)) {
      for (const part of msg.message.content) {
        if (part.type === "tool_use") toolCalls[part.name] = (toolCalls[part.name] ?? 0) + 1;
      }
    }
    if (msg.type === "result") result = msg;
  }
  return { toolCalls, result };
}

function changedFiles(workDir) {
  try {
    return execFileSync("git", ["diff", "--name-only"], { cwd: workDir, encoding: "utf-8" })
      .split("\n").filter(Boolean);
  } catch { return []; }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.arms.includes("on") && !existsSync(DIST_CLI)) {
    throw new Error("dist/cli/index.js not found. Run `npm run build` first.");
  }
  const allTasks = JSON.parse(await fs.readFile(path.join(HERE, "tasks.json"), "utf-8"));
  const tasks = opts.tasks.length ? allTasks.filter((t) => opts.tasks.includes(t.id)) : allTasks;
  if (tasks.length === 0) throw new Error("No matching tasks.");

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = path.join(opts.out, stamp);
  await fs.mkdir(outDir, { recursive: true });
  const resultsPath = path.join(outDir, "results.jsonl");
  const cacheDir = path.join(HERE, ".cache");

  const plan = [];
  for (const task of tasks)
    for (const model of opts.models)
      for (let run = 0; run < opts.runs; run++) {
        // Alternate which arm goes first so prompt-cache warmth can't favour one side.
        const order = run % 2 === 0 ? opts.arms : [...opts.arms].reverse();
        for (const arm of order) plan.push({ task, model, run, arm });
      }

  console.log(`${plan.length} sessions planned (${tasks.length} task(s) x ${opts.models.length} model(s) x ${opts.runs} run(s) x ${opts.arms.length} arm(s)). Budget cap per session: $${opts.maxBudgetUsd}.`);
  if (opts.dryRun) {
    for (const p of plan) console.log(`  ${p.task.id}  ${p.model}  run ${p.run + 1}  parecode ${p.arm}`);
    return;
  }

  let i = 0;
  for (const p of plan) {
    i++;
    const src = await ensureRepo(p.task, cacheDir);
    const workDir = await freshCopy(src);
    const cfg = await writeArmConfig(p.arm, workDir);
    process.stdout.write(`[${i}/${plan.length}] ${p.task.id}  ${p.model}  run ${p.run + 1}  parecode ${p.arm} ... `);
    const started = Date.now();
    const { code, stdout, stderr } = await runClaude(opts, p.model, p.task.prompt, workDir, cfg);
    const { toolCalls, result } = parseStream(stdout);
    const check = await checkCallSites(workDir, p.task.check);
    const record = {
      task: p.task.id,
      model: p.model,
      run: p.run + 1,
      arm: p.arm,
      exitCode: code,
      isError: result?.is_error ?? true,
      error: result?.is_error ? String(result?.result ?? stderr).slice(0, 300) : undefined,
      costUsd: result?.total_cost_usd ?? null,
      turns: result?.num_turns ?? null,
      durationMs: result?.duration_ms ?? Date.now() - started,
      usage: result?.usage ? {
        input: result.usage.input_tokens ?? 0,
        cacheRead: result.usage.cache_read_input_tokens ?? 0,
        cacheWrite: result.usage.cache_creation_input_tokens ?? 0,
        output: result.usage.output_tokens ?? 0,
      } : null,
      toolCalls,
      parecodeCalls: Object.entries(toolCalls)
        .filter(([name]) => name.toLowerCase().includes("parecode"))
        .reduce((s, [, n]) => s + n, 0),
      filesChanged: changedFiles(workDir).filter((f) => !f.startsWith(".parecode-ab/")),
      check,
    };
    await fs.appendFile(resultsPath, JSON.stringify(record) + "\n");
    console.log(`${check.pass ? "PASS" : "FAIL"}  $${record.costUsd ?? "?"}  ${record.turns ?? "?"} turns${record.isError ? "  (error: " + (record.error ?? "").slice(0, 80) + ")" : ""}`);
    if (!opts.keep) await fs.rm(workDir, { recursive: true, force: true });
    else console.log(`    kept: ${workDir}`);
    if (record.isError && /authenticat|not signed in|log ?in|api key/i.test(record.error ?? "")) {
      console.error("\nClaude Code isn't signed in for this shell, so the remaining sessions would fail too. Run `claude` once to sign in, then start again.");
      process.exitCode = 1;
      break;
    }
  }

  const records = (await fs.readFile(resultsPath, "utf-8")).trim().split("\n").map((l) => JSON.parse(l));
  const md = summarize(records);
  await fs.writeFile(path.join(outDir, "summary.md"), md);
  console.log("\n" + md);
  console.log(`Raw results: ${resultsPath}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
