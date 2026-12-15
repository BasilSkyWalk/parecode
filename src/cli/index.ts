#!/usr/bin/env node
import { McpAdapter } from "../adapters/mcp.js";
import { SearchEngine, SearchArgs } from "../engine/search.js";
import { ParecodeSearchToolSpec } from "../tools/search.js";
import { EditEngine, EditRequest } from "../engine/edit.js";
import { ParecodeEditToolSpec } from "../tools/edit.js";
import { ExpandEngine, ExpandArgs } from "../engine/expand.js";
import { ParecodeExpandToolSpec } from "../tools/expand.js";
import { RenameEngine, RenameArgs } from "../engine/rename.js";
import { ParecodeRenameToolSpec } from "../tools/rename.js";
import { initCommand } from "./init.js";
import { statsCommand } from "./stats.js";
import { pruneCommand } from "./prune.js";
import { doctorCommand } from "./doctor.js";
import { flushCommand } from "./flush.js";
import { hookCommand } from "./hook.js";
import { tokensCommand } from "./tokens.js";
import { envelopeCommand } from "./envelope.js";
import { runStartupCleanup } from "../stats/retention.js";
import { updateCommand } from "./update.js";
import envPaths from "env-paths";

/**
 * Tools only reach files inside the project root: the working directory the
 * MCP client started us in, or `--root <dir>`.
 */
function applyRootFlag(args: string[]): void {
  const i = args.indexOf("--root");
  if (i === -1) return;
  const dir = args[i + 1];
  if (!dir || dir.startsWith("--")) {
    throw new Error("--root needs a folder, e.g. parecode serve --root /path/to/project");
  }
  process.chdir(dir);
}

async function serve(args: string[] = []) {
  applyRootFlag(args);
  const adapter = new McpAdapter({ projectRoot: process.cwd() });
  await adapter.initTracker();

  void runStartupCleanup(envPaths("parecode").data, (msg, meta) => adapter.log("info", msg, meta));

  const searchEngine = new SearchEngine(adapter);
  adapter.registerTool(
    ParecodeSearchToolSpec,
    async (args: unknown, _extra?: unknown) => {
      const searchArgs = args as SearchArgs;
      return await searchEngine.search(searchArgs);
    }
  );

  const editEngine = new EditEngine(adapter);
  adapter.registerTool(
    ParecodeEditToolSpec,
    async (args: unknown, _extra?: unknown) => {
      const editArgs = args as EditRequest;
      return await editEngine.edit(editArgs);
    }
  );

  const expandEngine = new ExpandEngine(adapter);
  adapter.registerTool(
    ParecodeExpandToolSpec,
    async (args: unknown, _extra?: unknown) => {
      const expandArgs = args as ExpandArgs;
      return await expandEngine.expand(expandArgs);
    }
  );

  const renameEngine = new RenameEngine(adapter);
  adapter.registerTool(
    ParecodeRenameToolSpec,
    async (args: unknown, _extra?: unknown) => {
      return await renameEngine.rename(args as RenameArgs);
    }
  );

  await adapter.start();

  const shutdown = async () => {
    await adapter.finalizeTracker();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || "serve";

  switch (cmd) {
    case "serve":
      await serve(args.slice(1));
      break;
    case "init":
      await initCommand(args.slice(1));
      break;
    case "stats":
      await statsCommand(args.slice(1));
      break;
    case "prune":
      await pruneCommand(args.slice(1));
      break;
    case "doctor":
      await doctorCommand(args.slice(1));
      break;
    case "flush":
      await flushCommand();
      break;
    case "hook":
      await hookCommand(args.slice(1));
      break;
    case "tokens":
      await tokensCommand(args.slice(1));
      break;
    case "envelope":
      await envelopeCommand(args.slice(1));
      break;
    case "update":
      process.exitCode = await updateCommand(args.slice(1));
      break;
    default:
      process.stderr.write(`Unknown command: ${cmd}\n`);
      process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${err}\n`);
  process.exit(1);
});
