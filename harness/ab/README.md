# A/B benchmark: parecode on vs off

Runs the same Claude Code task with parecode switched on and off, on pinned public repos, and reports cost, turns, tokens, time and whether the edit was actually done. It's the same kind of test as the "Measured savings" table in the main README, rebuilt on public repos so anyone can repeat it on new Claude Code versions and models.

## What it runs

Two "change a signature, then update every call site" tasks, the kind of search-and-edit work parecode is built for:

| task | repo (pinned commit) | call sites |
|---|---|--:|
| `ts-nest-getclassscope` | nestjs/nest, TypeScript | 11 in 5 files |
| `cs-unitask-addcontinuation` | Cysharp/UniTask, C# (Unity) | 11 in 5 files |

The prompts are in `tasks.json`. Each session:

1. Gets a fresh copy of the repo at the pinned commit.
2. Runs `claude -p` headless with `bypassPermissions` (safe here: it only touches the throwaway copy) and a per-session budget cap.
3. **parecode on:** loads this checkout's `dist/` as the MCP server plus the same SessionStart and PreToolUse hooks that `parecode init` installs. **parecode off:** no MCP servers and no hooks. Your own user settings (including a globally installed parecode hook or plugin) are not loaded in either arm, so they can't leak into the "off" arm.
4. Checks the result: the definition has the new parameter and all 11 call sites pass the new argument.

Runs alternate which arm goes first, so neither side always gets a warm prompt cache.

## Run it

Needs Node 20+, git, and Claude Code signed in on your machine.

```sh
npm ci
npm run build
node harness/ab/run.mjs --model claude-sonnet-5-5 --model claude-opus-5-5 --runs 3
```

Options:

- `--model <id>`: repeat for several models. Default `claude-sonnet-5-5`.
- `--runs <n>`: runs per arm. Default 3.
- `--task <id>`: only run one task (repeatable).
- `--arms on,off`: run one arm only, e.g. to add more runs later.
- `--max-budget-usd <n>`: cap per session. Default 5.
- `--keep`: keep each session's working copy so you can look at the diff.
- `--dry-run`: print the plan without starting any sessions.

The default plan is 2 tasks x 3 runs x 2 arms = 12 sessions per model. Every session uses your Claude usage (or API credit).

Results go to `harness/ab/results/<timestamp>/`: `results.jsonl` (one record per session, including tool-call counts) and `summary.md` (means, medians and the on-vs-off change per task and model).

## Not covered

- **Code Mode:** it only runs in an interactive terminal session, so headless `-p` runs can't use it.
- **The `parecode-explore` plugin:** left out because it moves searching to a different model, which would mix two effects in one cost number.
- **Correctness beyond call sites:** the check counts arguments at every call site; it doesn't compile the project.

The older `harness/run-sessions.ts` and `report.md` are the first-milestone truncation experiment and use options that no longer exist; they're kept for the record.
