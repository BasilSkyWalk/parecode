import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import envPaths from "env-paths";
import { ToolHost, ToolSpec, ToolHandler, SubagentResult } from "./base.js";
import { resolveCommand, spawnCommand } from "../infra/spawn.js";
import { ProjectScope, SPILL_FILE_PREFIX, atomicWrite } from "../infra/projectScope.js";

import { Tracker } from "../stats/tracker.js";
import { EnvelopeLogger } from "../stats/envelope.js";

const processStartupId = `${process.pid}-${process.hrtime.bigint().toString()}`;

export class McpAdapter implements ToolHost {
  private server: Server;
  private tracker: Tracker;
  private envelope: EnvelopeLogger;
  private tools: Map<string, { spec: ToolSpec; handler: ToolHandler }> = new Map();
  private requestExtra = new AsyncLocalStorage<any>();
  private realpathCache = new Map<string, string>();
  private dirListCache = new Map<string, string[]>();
  private scope: ProjectScope;

  constructor(opts: { projectRoot?: string } = {}) {
    this.scope = new ProjectScope(opts.projectRoot ?? process.cwd(), () => this.sessionDataPath());
    this.tracker = new Tracker();
    this.envelope = new EnvelopeLogger(this.tracker.getSessionId());
    this.server = new Server(
      { name: "parecode", version: "0.0.0" },
      { capabilities: { tools: {} } }
    );

    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: Array.from(this.tools.values()).map(t => ({
          name: t.spec.name,
          description: t.spec.description,
          inputSchema: t.spec.inputSchema as any
        }))
      };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      return this.requestExtra.run(extra, async () => {
        const tool = this.tools.get(request.params.name);
        if (!tool) {
          throw new Error(`Tool not found: ${request.params.name}`);
        }
        const startedAt = Date.now();
        try {
          const result = await tool.handler(request.params.arguments, extra);
          const text = JSON.stringify(result);
          this.envelope.record({
            toolCall: tool.spec.name,
            bytesReturned: Buffer.byteLength(text, "utf-8"),
            durationMs: Date.now() - startedAt,
            isError: false,
          }).catch(() => {});
          return {
            content: [{ type: "text", text }]
          };
        } catch (error) {
          const err = error as Error;
          const errorText = `Error: ${err.message}`;
          this.recordStat({
            toolCall: tool.spec.name,
            estimatedNativeTokens: 0,
            actualTokens: 0,
            callsBatched: 0,
            error: err.message,
          });
          this.envelope.record({
            toolCall: tool.spec.name,
            bytesReturned: Buffer.byteLength(errorText, "utf-8"),
            durationMs: Date.now() - startedAt,
            isError: true,
          }).catch(() => {});
          return {
            content: [{ type: "text", text: errorText }],
            isError: true,
          };
        }
      });
    });
  }

  public async initTracker(): Promise<void> {
    await this.tracker.init();
    await this.envelope.init();
  }

  public async finalizeTracker(): Promise<void> {
    await this.tracker.finalize();
    await this.envelope.flush();
  }

  public registerTool(spec: ToolSpec, handler: ToolHandler): void {
    this.tools.set(spec.name, { spec, handler });
  }

  public projectRoot(): string {
    return this.scope.root;
  }

  public async resolveProjectPath(p: string): Promise<string> {
    return this.scope.resolve(p);
  }

  public async readFile(p: string): Promise<string> {
    return await fs.readFile(await this.scope.resolve(p), "utf-8");
  }

  public async writeFile(p: string, content: string): Promise<void> {
    await atomicWrite(await this.scope.resolve(p), content);
  }

  public async readDataFile(p: string): Promise<string> {
    return await fs.readFile(this.scope.resolveData(p), "utf-8");
  }

  public async writeDataFile(p: string, content: string): Promise<void> {
    const abs = this.scope.resolveData(p);
    await atomicWrite(abs, content);
    if (path.basename(abs).startsWith(SPILL_FILE_PREFIX)) this.scope.allowOwnFile(abs);
  }

  public async realpath(p: string): Promise<string> {
    if (this.realpathCache.has(p)) {
      return this.realpathCache.get(p)!;
    }
    try {
      const fs = await import("node:fs/promises");
      const rp = await fs.realpath(p);
      this.realpathCache.set(p, rp);
      return rp;
    } catch {
      this.realpathCache.set(p, p);
      return p;
    }
  }

  public async listDirs(p: string, depth: number): Promise<string[]> {
    await this.scope.resolve(p);
    const cacheKey = `${p}:${depth}`;
    if (this.dirListCache.has(cacheKey)) {
      return this.dirListCache.get(cacheKey)!;
    }
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const result: string[] = [];
    async function walk(currentPath: string, currentDepth: number) {
      if (currentDepth > depth) return;
      try {
        const dirents = await fs.readdir(currentPath, { withFileTypes: true });
        for (const dirent of dirents) {
          if (dirent.isDirectory() && !dirent.name.startsWith(".")) {
            const fullPath = path.join(currentPath, dirent.name);
            result.push(fullPath);
            await walk(fullPath, currentDepth + 1);
          }
        }
      } catch {}
    }
    await walk(p, 1);
    this.dirListCache.set(cacheKey, result);
    return result;
  }

  public async statFile(p: string): Promise<{ mtimeMs: number; size: number }> {
    const stats = await fs.stat(await this.scope.resolve(p));
    return {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
    };
  }

  public log(
    level: "info" | "warn" | "error",
    msg: string,
    meta?: object
  ): void {
    const logLine = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      msg,
      meta,
    });
    process.stderr.write(logLine + "\n");
  }

  public recordStat(event: any): void {
    this.tracker.record(event).catch(() => {});
  }

  public async exec(cmd: string, args: string[], cwd?: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return spawnCommand(cmd, args, cwd);
  }

  public async resolveCommand(cmd: string): Promise<string | null> {
    return resolveCommand(cmd);
  }

  public async dispatchSubagent(_prompt: string, _model: string): Promise<SubagentResult> {
    return {
      status: "unavailable",
      detail: "subagent dispatch is not implemented in the MCP adapter (v1); the host model should invoke its own Task tool",
    };
  }

  public sessionId(): string {
    const extra = this.requestExtra.getStore();
    return extra?.sessionId ?? extra?._meta?.sessionId ?? processStartupId;
  }

  public sessionDataPath(): string {
    return path.join(envPaths("parecode").data, "sessions");
  }

  public async start(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    this.log("info", "Parecode MCP server started");
  }
}
