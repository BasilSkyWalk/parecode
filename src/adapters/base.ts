export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export type ToolHandler = (args: any, extra?: any) => Promise<unknown>;

export type SubagentResult =
  | { status: "unavailable"; detail: string }
  | { status: "success"; output: string };

export interface ToolHost {
  registerTool(spec: ToolSpec, handler: ToolHandler): void;
  /**
   * The folder tools work in. readFile, writeFile, statFile and listDirs
   * resolve relative paths against it and refuse anything outside it,
   * including paths that reach outside through a symlink.
   */
  projectRoot(): string;
  /**
   * Checks a tool-supplied path and returns it as an absolute path inside
   * projectRoot(). Use before handing a path to a subprocess (ripgrep,
   * TypeScript) that does its own file access. Throws PathOutsideProjectError.
   */
  resolveProjectPath(path: string): Promise<string>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  /** parecode's own state (session memory, spills) under sessionDataPath(); never a tool argument. */
  readDataFile(path: string): Promise<string>;
  writeDataFile(path: string, content: string): Promise<void>;
  log(level: "info" | "warn" | "error", msg: string, meta?: object): void;
  recordStat(event: any): void;
  exec(cmd: string, args: string[], cwd?: string): Promise<{ stdout: string; stderr: string; code: number | null }>;
  resolveCommand(cmd: string): Promise<string | null>;
  realpath(path: string): Promise<string>;
  listDirs(path: string, depth: number): Promise<string[]>;
  statFile(path: string): Promise<{ mtimeMs: number; size: number }>;
  dispatchSubagent(prompt: string, model: string): Promise<SubagentResult>;
  sessionId(): string;
  sessionDataPath(): string;
}
