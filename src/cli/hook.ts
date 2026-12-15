import * as fs from "node:fs/promises";

const SESSION_START_DIRECTIVE =
  "Parecode is registered in this session. Two rules:\n\n" +
  "1. ParecodeSearch over Grep + Read — including shell grep and same-file re-reads.\n" +
  "   Use ParecodeSearch whenever you want to find code AND see its context. Concretely, ParecodeSearch is the right tool when ANY of these is true:\n" +
  "   (a) you are about to run `grep`, `egrep`, `fgrep`, `rg`, or `ripgrep` via the Bash tool (on macOS, Linux and WSL this is how Claude Code searches; ParecodeSearch accepts the same regex),\n" +
  "   (b) you would call the Grep tool (Windows, or sessions that enable it) and then Read one or more matched files for context,\n" +
  "   (c) you have Read the same file more than once this turn at different line ranges — that is the search-then-read pattern in disguise; replace those Reads with one ParecodeSearch whose pattern OR'es the symbols you were looking for,\n" +
  "   (d) you are reading a file specifically to find a few symbols — pass those symbols as the ParecodeSearch pattern instead and skip the full Read.\n" +
  "   ParecodeSearch returns only the relevant windows in a single call, with per-file chunking that prevents context blowups.\n\n" +
  "2. ParecodeEdit over Edit / MultiEdit whenever ANY of the following is true:\n" +
  "   (a) you are about to make 2 or more edits to the same file (even to a markdown / spec / config file — batching is not a code-only rule),\n" +
  "   (b) you are editing across multiple files,\n" +
  "   (c) your oldString was captured from a Read that happened before other edits, so whitespace or line numbers may have drifted (use fuzzy: true; fuzzy: 'aggressive' also normalizes Unicode lookalikes),\n" +
  "   (d) the changes are logically one revision and should land atomically (ParecodeEdit applies all-or-nothing; a sequence of Edit calls can leave the file half-updated if one fails).\n" +
  "   Default: if you find yourself planning a second Edit to a file you already edited this turn, the first Edit was the wrong tool — use ParecodeEdit.\n\n" +
  "Escape hatch: include '#no-parecode' anywhere in your message to skip both rules for that turn and prefer the native tools.";

const GREP_REDIRECT_REASON =
  "Use ParecodeSearch instead — it accepts the same regex pattern, returns matches with surrounding context windows in a single call, and avoids the separate Read steps that follow Grep. " +
  "Call ParecodeSearch with { pattern, paths? } using your current regex.";

const BASH_SEARCH_REDIRECT_REASON =
  "Use ParecodeSearch instead of shell grep/rg — it accepts the same regex pattern (extended regex), returns matches with surrounding context windows in a single call, and respects ignore files. " +
  "Translate your command: the search pattern becomes ParecodeSearch's `pattern`; the path(s) become `paths`. " +
  "If you genuinely need shell grep/rg for non-search use (e.g. piping into another command), the user can include '#no-parecode' in their next message to bypass this hook for that turn.";

const BASH_SEARCH_COMMAND_RE = /(^|[;&|`(\n]|\$\()\s*(grep|egrep|fgrep|rg|ripgrep)(\s|$)/;

const ESCAPE_HATCH = "#no-parecode";

// Only the tail of the transcript is read: the latest user prompt is near the end,
// and transcripts of long sessions can run to many megabytes.
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

interface PreToolUseInput {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  hook_event_name?: string;
  transcript_path?: string;
}

interface TranscriptEntry {
  type?: string;
  isMeta?: boolean;
  message?: { role?: string; content?: unknown };
}

function userPromptText(entry: TranscriptEntry): string | null {
  if (entry.type !== "user" || entry.isMeta) return null;
  const content = entry.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  // A user entry that only carries tool results is not a prompt the person typed.
  const texts = content
    .filter((b): b is { type: string; text: string } =>
      !!b && typeof b === "object" && (b as { type?: unknown }).type === "text" &&
      typeof (b as { text?: unknown }).text === "string")
    .map((b) => b.text);
  return texts.length > 0 ? texts.join("\n") : null;
}

/**
 * True when the user's latest prompt in this session contains '#no-parecode'.
 * Any failure to read or parse the transcript counts as "not opted out".
 */
export async function latestPromptOptsOut(transcriptPath: string | undefined): Promise<boolean> {
  if (!transcriptPath) return false;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(transcriptPath, "r");
    const { size } = await handle.stat();
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    await handle.read(buf, 0, buf.length, start);
    const lines = buf.toString("utf-8").split("\n");
    if (start > 0) lines.shift(); // first line is probably cut mid-record
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry: TranscriptEntry;
      try {
        entry = JSON.parse(line) as TranscriptEntry;
      } catch {
        continue;
      }
      const text = userPromptText(entry);
      if (text !== null) return text.includes(ESCAPE_HATCH);
    }
    return false;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function isBashSearchCommand(input: PreToolUseInput): boolean {
  if (input.tool_name !== "Bash") return false;
  const cmd = input.tool_input?.["command"];
  if (typeof cmd !== "string") return false;
  return BASH_SEARCH_COMMAND_RE.test(cmd);
}

async function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

// Pass-through: print nothing and exit 0, so Claude Code's normal permission flow
// decides. Returning permissionDecision "allow" here would skip the user's
// permission prompt for every matched call (every Bash command included).
function passThrough(): void {}

function emitDeny(reason: string): void {
  const payload = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
  process.stdout.write(JSON.stringify(payload) + "\n");
}

async function sessionStart(): Promise<void> {
  const payload = {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: SESSION_START_DIRECTIVE,
    },
  };
  process.stdout.write(JSON.stringify(payload) + "\n");
}

async function preToolUse(): Promise<void> {
  const raw = await readStdin();
  let input: PreToolUseInput = {};
  if (raw.trim()) {
    try {
      input = JSON.parse(raw);
    } catch {
      passThrough();
      return;
    }
  }
  // Glob (Windows) and shell `find` list files by name, which ParecodeSearch
  // doesn't replace, so they pass through. Older installs may still route Glob here.
  const wantsRedirect =
    input.tool_name === "Grep" || isBashSearchCommand(input);
  if (!wantsRedirect || (await latestPromptOptsOut(input.transcript_path))) {
    passThrough();
    return;
  }
  emitDeny(input.tool_name === "Grep" ? GREP_REDIRECT_REASON : BASH_SEARCH_REDIRECT_REASON);
}

export async function hookCommand(args: string[]) {
  const subcommand = args[0];
  if (subcommand === "session-start") {
    await sessionStart();
    return;
  }
  if (subcommand === "pre-tool-use") {
    await preToolUse();
    return;
  }
  process.stderr.write(`Unknown hook subcommand: ${subcommand || "(none)"}\n`);
  process.exit(1);
}
