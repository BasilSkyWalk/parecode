import * as fs from "node:fs/promises";
import * as path from "node:path";
import envPaths from "env-paths";
import { ToolHost, ToolSpec, ToolHandler, SubagentResult } from "./base.js";
import { resolveCommand, spawnCommand } from "../infra/spawn.js";
import { ProjectScope, SPILL_FILE_PREFIX, atomicWrite } from "../infra/projectScope.js";

const processStartupId = `${process.pid}-${process.hrtime.bigint().toString()}`;

export class CliAdapter implements ToolHost {
  private tools: Map<string, { spec: ToolSpec; handler: ToolHandler }> = new Map();
  private realpathCache = new Map<string, string>();
  private dirListCache = new Map<string, string[]>();
  private scope: ProjectScope;

  constructor(opts: { projectRoot?: string } = {}) {
    this.scope = new ProjectScope(opts.projectRoot ?? process.cwd(), () => this.sessionDataPath());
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

  public async readFile(filepath: string): Promise<string> {
    return await fs.readFile(await this.scope.resolve(filepath), "utf-8");
  }

  public async writeFile(filepath: string, content: string): Promise<void> {
    await atomicWrite(await this.scope.resolve(filepath), content);
  }

  public async readDataFile(p: string): Promise<string> {
    return await fs.readFile(this.scope.resolveData(p), "utf-8");
  }

  public async writeDataFile(p: string, content: string): Promise<void> {
    const abs = this.scope.resolveData(p);
    await atomicWrite(abs, content);
    if (path.basename(abs).startsWith(SPILL_FILE_PREFIX)) this.scope.allowOwnFile(abs);
  }

  public log(level: "info" | "warn" | "error", msg: string, meta?: object): void {
    const logLine = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      msg,
      meta,
    });
    process.stderr.write(logLine + "\n");
  }

  public recordStat(event: any): void {
  }

  public async exec(cmd: string, args: string[], cwd?: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return spawnCommand(cmd, args, cwd);
  }

  public async resolveCommand(cmd: string): Promise<string | null> {
    return resolveCommand(cmd);
  }

  public async realpath(p: string): Promise<string> {
    if (this.realpathCache.has(p)) {
      return this.realpathCache.get(p)!;
    }
    try {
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

  public async statFile(filepath: string): Promise<{ mtimeMs: number; size: number }> {
    const stats = await fs.stat(await this.scope.resolve(filepath));
    return {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
    };
  }

  public async dispatchSubagent(_prompt: string, _model: string): Promise<SubagentResult> {
    return {
      status: "unavailable",
      detail: "subagent dispatch is not implemented in the CLI adapter",
    };
  }

  public sessionId(): string {
    return processStartupId;
  }

  public sessionDataPath(): string {
    return path.join(envPaths("parecode").data, "sessions");
  }
}
