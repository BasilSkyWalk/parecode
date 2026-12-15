import { ToolHost } from "../adapters/base.js";
import { estimateTokens } from "../stats/estimator.js";
import { load, persist, markSpillConsumed, dataIo } from "./sessionMemory.js";
import { isOutsideProjectError } from "../infra/projectScope.js";

export interface ExpandArgs {
  file: string;
  startLine: number;
  endLine: number;
  contextBefore?: number;
  contextAfter?: number;
}

export interface ExpandResult {
  status: "success" | "error";
  file: string;
  content?: string;
  lineRange?: [number, number];
  estimatedTokens?: number;
  detail?: string;
  corrected?: string[];
}

function coerceInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.round(value);
}

export class ExpandEngine {
  constructor(private host: ToolHost) {}

  public async expand(args: ExpandArgs): Promise<ExpandResult> {
    const corrected: string[] = [];

    let startLine = coerceInt(args.startLine);
    let endLine = coerceInt(args.endLine);
    if (startLine === undefined || endLine === undefined) {
      return { status: "error", file: args.file, detail: "invalid_line_numbers" };
    }
    if (!Number.isInteger(args.startLine) || !Number.isInteger(args.endLine)) {
      corrected.push("rounded_line_numbers");
    }

    let before = coerceInt(args.contextBefore ?? 0) ?? 0;
    let after = coerceInt(args.contextAfter ?? 0) ?? 0;
    if (before < 0) before = 0;
    if (after < 0) after = 0;

    if (startLine < 1) {
      startLine = 1;
      corrected.push("clamped_start");
    }
    if (endLine < startLine) {
      const lo = Math.max(1, Math.min(startLine, endLine));
      const hi = Math.max(startLine, endLine);
      startLine = lo;
      endLine = hi;
      corrected.push("swapped_range");
    }

    let raw: string;
    let nativeSize = 0;
    try {
      raw = await this.host.readFile(args.file);
      nativeSize = Buffer.byteLength(raw, "utf8");
    } catch (e) {
      if (isOutsideProjectError(e)) {
        this.host.log("warn", "expand refused a path outside the project", { file: args.file });
        return { status: "error", file: args.file, detail: "outside_project" };
      }
      const code = (e as NodeJS.ErrnoException).code;
      const detail = code === "ENOENT" ? "file_not_found" : "read_failed";
      this.host.log("warn", "expand read failed", { file: args.file, code });
      return { status: "error", file: args.file, detail };
    }

    const lines = raw.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const fileLineCount = lines.length;

    if (fileLineCount === 0) {
      return { status: "error", file: args.file, detail: "empty_range" };
    }

    const startClamped = Math.max(1, Math.min(startLine - before, fileLineCount));
    const endClamped = Math.max(1, Math.min(endLine + after, fileLineCount));

    if (startClamped > endClamped) {
      return { status: "error", file: args.file, detail: "empty_range" };
    }

    const slice = lines.slice(startClamped - 1, endClamped).join("\n") + "\n";
    const estimatedTokens = estimateTokens(slice);

    this.host.recordStat({
      toolCall: "ParecodeExpand",
      file: args.file,
      estimatedNativeTokens: Math.ceil(nativeSize / 4),
      actualTokens: estimatedTokens,
      callsBatched: 1,
    });

    try {
      const sessionId = this.host.sessionId();
      const dir = this.host.sessionDataPath();
      const io = dataIo(this.host);
      const memory = await load(io, dir, sessionId);
      if (memory.spills.some((s) => s.path === args.file && !s.consumed)) {
        await persist(io, dir, markSpillConsumed(memory, args.file));
      }
    } catch (e) {
      this.host.log("warn", "failed to mark spill consumed in expand", { error: String(e) });
    }

    return {
      status: "success",
      file: args.file,
      content: slice,
      lineRange: [startClamped, endClamped],
      estimatedTokens,
      ...(corrected.length > 0 ? { corrected } : {}),
    };
  }
}
