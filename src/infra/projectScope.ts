import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Thrown when a tool asks for a file outside the project folder, either
 * directly (absolute path, `..`) or through a symlink that leads out.
 */
export class PathOutsideProjectError extends Error {
  readonly code = "EOUTSIDEPROJECT";
  constructor(readonly requestedPath: string) {
    super(`'${requestedPath}' is outside the project folder. Parecode only reads and writes files inside the project.`);
    this.name = "PathOutsideProjectError";
  }
}

export function isOutsideProjectError(e: unknown): e is PathOutsideProjectError {
  return (e as { code?: unknown } | null)?.code === "EOUTSIDEPROJECT";
}

/**
 * True when `child` is `parent` or sits below it. Works segment by segment,
 * so `/proj-other` is not inside `/proj`, and on Windows a different drive
 * or a UNC path is never inside a drive-letter root.
 */
export function isPathInside(parent: string, child: string, p: typeof path = path): boolean {
  const rel = p.relative(parent, child);
  if (rel === "") return true;
  if (p.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(".." + p.sep);
}

/**
 * Real path of `abs`, following every symlink. For a path that doesn't exist
 * yet, the deepest existing ancestor is resolved and the rest appended, so a
 * new file under a symlinked folder is judged by where that folder really is.
 * A dangling symlink can't be judged, so it is refused.
 */
async function realpathAllowMissing(abs: string, requested: string): Promise<string> {
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = await fs.realpath(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
      try {
        await fs.lstat(cur);
        // It exists as an entry but can't be resolved: a symlink whose target is missing.
        throw new PathOutsideProjectError(requested);
      } catch (le) {
        if (isOutsideProjectError(le)) throw le;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Keeps every file a tool touches inside one project folder, and parecode's
 * own state inside its data folder. Both adapters route their file methods
 * through this, so every tool gets the same check.
 */
export class ProjectScope {
  readonly root: string;
  private realRoot?: Promise<string>;
  // Spill files parecode wrote in this process; tools may read them back.
  private readonly ownFiles = new Set<string>();

  constructor(root: string, private readonly dataDir: () => string) {
    this.root = path.resolve(root);
  }

  /**
   * Absolute path for a tool-supplied path, or PathOutsideProjectError when
   * it (or the place a symlink in it leads) is outside the project. Do all
   * I/O on the returned path, not on the original string.
   */
  async resolve(target: string): Promise<string> {
    if (typeof target !== "string" || target.length === 0 || target.includes("\0")) {
      throw new PathOutsideProjectError(String(target));
    }
    const abs = path.resolve(this.root, target);
    if (this.ownFiles.has(abs)) return abs;
    const real = await realpathAllowMissing(abs, target);
    if (!isPathInside(await this.getRealRoot(), real)) {
      throw new PathOutsideProjectError(target);
    }
    return abs;
  }

  /** Path inside parecode's data folder, for its own session and spill files. */
  resolveData(target: string): string {
    const dir = path.resolve(this.dataDir());
    const abs = path.resolve(dir, target);
    if (target.includes("\0") || !isPathInside(dir, abs) || abs === dir) {
      throw new Error(`Refusing to use '${target}': not inside parecode's data folder`);
    }
    return abs;
  }

  /** Lets tools read back a file parecode itself wrote (a search spill). */
  allowOwnFile(abs: string): void {
    this.ownFiles.add(path.resolve(abs));
  }

  private getRealRoot(): Promise<string> {
    if (!this.realRoot) {
      this.realRoot = fs.realpath(this.root).catch(() => this.root);
    }
    return this.realRoot;
  }
}

/** Write via a temp file in the same folder, then rename over the target. */
export async function atomicWrite(filepath: string, content: string): Promise<void> {
  const tmpPath = `${filepath}.${process.pid}-${randomUUID()}.parecodetmp`;
  let fh;
  try {
    fh = await fs.open(tmpPath, "w");
    await fh.writeFile(content, "utf-8");
    await fh.sync();
  } finally {
    if (fh) {
      await fh.close();
    }
  }
  await fs.rename(tmpPath, filepath);

  const dir = path.dirname(filepath);
  fs.readdir(dir).then((files) => {
    for (const f of files) {
      if (f.endsWith(".parecodetmp") && !f.includes(`.${process.pid}-`)) {
        fs.unlink(path.join(dir, f)).catch(() => {});
      }
    }
  }).catch(() => {});
}

export const SPILL_FILE_PREFIX = "parecode-spill-";
