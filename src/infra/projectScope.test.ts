import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { dir } from "tmp-promise";
import fs from "node:fs/promises";
import path from "node:path";
import { ProjectScope, PathOutsideProjectError, isPathInside, isOutsideProjectError } from "./projectScope.js";

const canSymlink = process.platform !== "win32";

describe("isPathInside", () => {
  it("handles POSIX paths segment by segment", () => {
    const p = path.posix;
    expect(isPathInside("/proj", "/proj", p)).toBe(true);
    expect(isPathInside("/proj", "/proj/src/a.ts", p)).toBe(true);
    expect(isPathInside("/proj", "/proj/..foo", p)).toBe(true);
    expect(isPathInside("/proj", "/proj-other/a.ts", p)).toBe(false);
    expect(isPathInside("/proj", "/etc/passwd", p)).toBe(false);
    expect(isPathInside("/proj", "/", p)).toBe(false);
  });

  it("handles Windows drive letters and UNC paths", () => {
    const w = path.win32;
    expect(isPathInside("C:\\proj", "C:\\proj\\src\\a.ts", w)).toBe(true);
    expect(isPathInside("C:\\proj", "c:\\PROJ\\src\\a.ts", w)).toBe(true);
    expect(isPathInside("C:\\proj", "C:\\proj-other\\a.ts", w)).toBe(false);
    expect(isPathInside("C:\\proj", "D:\\proj\\a.ts", w)).toBe(false);
    expect(isPathInside("C:\\proj", "\\\\server\\share\\a.ts", w)).toBe(false);
    expect(isPathInside("C:\\proj", w.resolve("C:\\proj", "..\\..\\Windows\\win.ini"), w)).toBe(false);
  });
});

describe("ProjectScope", () => {
  let base: string;
  let root: string;
  let outside: string;
  let dataDir: string;
  let cleanup: () => Promise<void>;
  let scope: ProjectScope;

  beforeEach(async () => {
    const tmp = await dir({ unsafeCleanup: true });
    base = tmp.path;
    cleanup = tmp.cleanup;
    root = path.join(base, "project");
    outside = path.join(base, "outside");
    dataDir = path.join(base, "data");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(root, "src", "a.ts"), "inside\n");
    await fs.writeFile(path.join(outside, "secret.txt"), "secret\n");
    scope = new ProjectScope(root, () => dataDir);
  });
  afterEach(async () => {
    await cleanup();
  });

  const refused = async (p: string) => {
    const err = await scope.resolve(p).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(PathOutsideProjectError);
    expect(isOutsideProjectError(err)).toBe(true);
    expect(String(err.message)).not.toContain("secret\n");
  };

  it("accepts relative and absolute paths inside the project", async () => {
    expect(await scope.resolve("src/a.ts")).toBe(path.join(root, "src", "a.ts"));
    expect(await scope.resolve(path.join(root, "src", "a.ts"))).toBe(path.join(root, "src", "a.ts"));
    expect(await scope.resolve(".")).toBe(root);
    expect(await scope.resolve("src/../src/a.ts")).toBe(path.join(root, "src", "a.ts"));
  });

  it("accepts files that don't exist yet, even under missing folders", async () => {
    expect(await scope.resolve("src/new.ts")).toBe(path.join(root, "src", "new.ts"));
    expect(await scope.resolve("a/b/c/new.ts")).toBe(path.join(root, "a", "b", "c", "new.ts"));
  });

  it("refuses .. escapes and absolute paths outside the project", async () => {
    await refused("../outside/secret.txt");
    await refused("src/../../outside/secret.txt");
    await refused(path.join(outside, "secret.txt"));
    await refused(path.join(base, "project-other", "x.ts"));
    await refused("../outside/new.txt");
  });

  it("refuses empty paths and NUL bytes", async () => {
    await refused("");
    await refused("src/a.ts\0.png");
  });

  it.skipIf(!canSymlink)("refuses a symlinked file that leads outside", async () => {
    await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
    await refused("link.txt");
  });

  it.skipIf(!canSymlink)("refuses new files under a symlinked folder that leads outside", async () => {
    await fs.symlink(outside, path.join(root, "out"), "dir");
    await refused("out/secret.txt");
    await refused("out/new.txt");
    await refused("out/deeper/new.txt");
  });

  it.skipIf(!canSymlink)("refuses a dangling symlink", async () => {
    await fs.symlink(path.join(outside, "missing.txt"), path.join(root, "dangling.txt"));
    await refused("dangling.txt");
  });

  it.skipIf(!canSymlink)("accepts symlinks that stay inside the project", async () => {
    await fs.symlink(path.join(root, "src", "a.ts"), path.join(root, "alias.ts"));
    expect(await scope.resolve("alias.ts")).toBe(path.join(root, "alias.ts"));
  });

  it.skipIf(!canSymlink)("judges a project root reached through a symlink by its real location", async () => {
    const linkedRoot = path.join(base, "linked-project");
    await fs.symlink(root, linkedRoot, "dir");
    const linked = new ProjectScope(linkedRoot, () => dataDir);
    expect(await linked.resolve("src/a.ts")).toBe(path.join(linkedRoot, "src", "a.ts"));
    await expect(linked.resolve(path.join(outside, "secret.txt"))).rejects.toBeInstanceOf(PathOutsideProjectError);
  });

  it("lets tools read back files parecode itself registered", async () => {
    const spill = path.join(dataDir, "parecode-spill-s-1.json");
    await refused(spill);
    scope.allowOwnFile(spill);
    expect(await scope.resolve(spill)).toBe(spill);
    await refused(path.join(dataDir, "s.json"));
  });

  it("keeps data files inside the data folder", () => {
    expect(scope.resolveData(path.join(dataDir, "s.json"))).toBe(path.join(dataDir, "s.json"));
    expect(() => scope.resolveData(path.join(dataDir, "..", "x.json"))).toThrow();
    expect(() => scope.resolveData(path.join(outside, "secret.txt"))).toThrow();
    expect(() => scope.resolveData(dataDir)).toThrow();
  });
});
