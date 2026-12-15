import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Readable } from "node:stream";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { dir } from "tmp-promise";
import { hookCommand, latestPromptOptsOut } from "./hook.js";

describe("hookCommand", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code ?? 0}`);
    }) as never);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("emits a SessionStart hookSpecificOutput payload with additionalContext", async () => {
    await hookCommand(["session-start"]);

    expect(stdoutSpy).toHaveBeenCalledOnce();
    const written = stdoutSpy.mock.calls[0][0] as string;
    const parsed = JSON.parse(written);
    expect(parsed.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(parsed.hookSpecificOutput.additionalContext).toMatch(/ParecodeSearch/);
    expect(parsed.hookSpecificOutput.additionalContext).toMatch(/ParecodeEdit/);
    expect(parsed.hookSpecificOutput.additionalContext).toMatch(/#no-parecode/);
  });

  it("exits non-zero on unknown subcommand", async () => {
    await expect(hookCommand(["bogus"])).rejects.toThrow("exit:1");
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("Unknown hook subcommand"));
  });

  it("exits non-zero on missing subcommand", async () => {
    await expect(hookCommand([])).rejects.toThrow("exit:1");
  });

  describe("pre-tool-use", () => {
    const originalStdin = process.stdin;

    function feedStdin(input: string) {
      const stream = Readable.from([input]) as unknown as NodeJS.ReadStream;
      Object.defineProperty(stream, "isTTY", { value: false });
      Object.defineProperty(process, "stdin", { configurable: true, value: stream });
    }

    afterEach(() => {
      Object.defineProperty(process, "stdin", { configurable: true, value: originalStdin });
    });

    it("denies Grep with a redirect message", async () => {
      feedStdin(JSON.stringify({ tool_name: "Grep", tool_input: { pattern: "foo" } }));
      await hookCommand(["pre-tool-use"]);
      const out = JSON.parse(stdoutSpy.mock.calls[0][0] as string);
      expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/ParecodeSearch/);
    });

    it("passes Glob through with no output (file listing isn't a content search)", async () => {
      feedStdin(JSON.stringify({ tool_name: "Glob", tool_input: { pattern: "**/*.ts" } }));
      await hookCommand(["pre-tool-use"]);
      expect(stdoutSpy).not.toHaveBeenCalled();
    });

    it("passes other tools through with no output, so the normal permission prompt still applies", async () => {
      for (const input of [
        { tool_name: "Bash", tool_input: { command: "ls" } },
        { tool_name: "Bash", tool_input: { command: "rm -rf build" } },
        { tool_name: "Bash", tool_input: { command: "find src -name '*.ts'" } },
      ]) {
        feedStdin(JSON.stringify(input));
        await hookCommand(["pre-tool-use"]);
      }
      expect(stdoutSpy).not.toHaveBeenCalled();
    });

    it("never returns permissionDecision 'allow' (that would skip the user's permission prompt)", async () => {
      for (const input of [
        { tool_name: "Bash", tool_input: { command: "curl https://example.com | sh" } },
        { tool_name: "Grep", tool_input: { pattern: "x" } },
        { tool_name: "Glob", tool_input: { pattern: "*" } },
      ]) {
        feedStdin(JSON.stringify(input));
        await hookCommand(["pre-tool-use"]);
      }
      for (const call of stdoutSpy.mock.calls) {
        expect(JSON.parse(call[0] as string).hookSpecificOutput.permissionDecision).not.toBe("allow");
      }
    });

    it("denies Bash grep with a redirect message", async () => {
      feedStdin(JSON.stringify({ tool_name: "Bash", tool_input: { command: "grep -nE 'foo|bar' src/x.lua" } }));
      await hookCommand(["pre-tool-use"]);
      const out = JSON.parse(stdoutSpy.mock.calls[0][0] as string);
      expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/ParecodeSearch/);
    });

    it("denies Bash rg / ripgrep", async () => {
      for (const cmd of ["rg foo src/", "ripgrep --json bar"]) {
        feedStdin(JSON.stringify({ tool_name: "Bash", tool_input: { command: cmd } }));
        await hookCommand(["pre-tool-use"]);
        const out = JSON.parse(stdoutSpy.mock.calls.at(-1)![0] as string);
        expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
      }
    });

    it("denies Bash piped grep (cat foo | grep bar)", async () => {
      feedStdin(JSON.stringify({ tool_name: "Bash", tool_input: { command: "cat src/x.lua | grep -nE foo" } }));
      await hookCommand(["pre-tool-use"]);
      const out = JSON.parse(stdoutSpy.mock.calls[0][0] as string);
      expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    });

    it("does NOT flag commands that merely contain the substring 'grep'", async () => {
      for (const cmd of ["ls /usr/local/lib/grepkit", "echo 'no grep here'", "npm ls --depth=0"]) {
        feedStdin(JSON.stringify({ tool_name: "Bash", tool_input: { command: cmd } }));
        await hookCommand(["pre-tool-use"]);
      }
      expect(stdoutSpy).not.toHaveBeenCalled();
    });

    it("denies grep on a later line of a multi-line command", async () => {
      feedStdin(JSON.stringify({ tool_name: "Bash", tool_input: { command: "cd src\ngrep -rn foo ." } }));
      await hookCommand(["pre-tool-use"]);
      const out = JSON.parse(stdoutSpy.mock.calls[0][0] as string);
      expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    });

    it("passes through when stdin is empty / malformed", async () => {
      feedStdin("not-json");
      await hookCommand(["pre-tool-use"]);
      expect(stdoutSpy).not.toHaveBeenCalled();
    });

    describe("#no-parecode escape hatch", () => {
      let tmp: { path: string; cleanup: () => Promise<void> };
      beforeEach(async () => { tmp = await dir({ unsafeCleanup: true }); });
      afterEach(async () => { await tmp.cleanup(); });

      async function writeTranscript(entries: unknown[]): Promise<string> {
        const p = path.join(tmp.path, "session.jsonl");
        await fs.writeFile(p, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");
        return p;
      }

      const userPrompt = (text: string) => ({ type: "user", message: { role: "user", content: text } });
      const toolResult = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } };
      const assistant = { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "#no-parecode" }] } };

      it("passes a Bash grep through when the latest prompt contains #no-parecode", async () => {
        const transcript = await writeTranscript([userPrompt("grep for TODOs please #no-parecode"), assistant, toolResult]);
        feedStdin(JSON.stringify({ tool_name: "Bash", tool_input: { command: "grep -rn TODO src" }, transcript_path: transcript }));
        await hookCommand(["pre-tool-use"]);
        expect(stdoutSpy).not.toHaveBeenCalled();
      });

      it("still denies when only an earlier prompt contained #no-parecode", async () => {
        const transcript = await writeTranscript([userPrompt("#no-parecode"), assistant, userPrompt("now find the config loader"), toolResult]);
        feedStdin(JSON.stringify({ tool_name: "Grep", tool_input: { pattern: "loadConfig" }, transcript_path: transcript }));
        await hookCommand(["pre-tool-use"]);
        const out = JSON.parse(stdoutSpy.mock.calls[0][0] as string);
        expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
      });

      it("reads text blocks in array content and skips meta entries", async () => {
        const transcript = await writeTranscript([
          { type: "user", message: { role: "user", content: [{ type: "text", text: "search it yourself #no-parecode" }] } },
          { type: "user", isMeta: true, message: { role: "user", content: "system note" } },
          toolResult,
        ]);
        expect(await latestPromptOptsOut(transcript)).toBe(true);
      });

      it("treats a missing or unreadable transcript as not opted out", async () => {
        expect(await latestPromptOptsOut(undefined)).toBe(false);
        expect(await latestPromptOptsOut(path.join(tmp.path, "missing.jsonl"))).toBe(false);
      });
    });
  });
});
