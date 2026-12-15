import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { dir } from "tmp-promise";
import fs from "node:fs/promises";
import path from "node:path";
import { CliAdapter } from "../adapters/cli.js";
import { ExpandEngine } from "./expand.js";
import { SearchEngine } from "./search.js";
import { EditEngine } from "./edit.js";
import { RenameEngine } from "./rename.js";

// Every tool must stay inside the project folder: no reads, writes or
// searches outside it, directly, through `..`, or through a symlink.

const canSymlink = process.platform !== "win32";
const SECRET = "TOP_SECRET_VALUE_42";

class TestAdapter extends CliAdapter {
  constructor(root: string, private dataDir: string) {
    super({ projectRoot: root });
  }
  public sessionDataPath(): string {
    return this.dataDir;
  }
}

let base: string;
let root: string;
let outside: string;
let dataDir: string;
let host: TestAdapter;
let cleanup: () => Promise<void>;

const secretFile = () => path.join(outside, "secret.ts");

beforeEach(async () => {
  const tmp = await dir({ unsafeCleanup: true });
  base = await fs.realpath(tmp.path);
  cleanup = tmp.cleanup;
  root = path.join(base, "project");
  outside = path.join(base, "outside");
  dataDir = path.join(base, "data");
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(root, "src", "a.ts"), "export const answer = 1;\nconsole.log(answer);\n");
  await fs.writeFile(secretFile(), `export const answer = "${SECRET}";\n`);
  host = new TestAdapter(root, dataDir);
});
afterEach(async () => {
  await cleanup();
});

const secretUnchanged = async () => {
  expect(await fs.readFile(secretFile(), "utf-8")).toBe(`export const answer = "${SECRET}";\n`);
};

describe("ParecodeExpand stays inside the project", () => {
  it("reads project files", async () => {
    const res = await new ExpandEngine(host).expand({ file: "src/a.ts", startLine: 1, endLine: 1 });
    expect(res.status).toBe("success");
    expect(res.content).toContain("answer");
  });

  it("refuses .. and absolute paths outside the project", async () => {
    for (const file of ["../outside/secret.ts", secretFile(), "src/../../outside/secret.ts"]) {
      const res = await new ExpandEngine(host).expand({ file, startLine: 1, endLine: 5 });
      expect(res.status).toBe("error");
      expect(res.detail).toBe("outside_project");
      expect(JSON.stringify(res)).not.toContain(SECRET);
    }
  });

  it.skipIf(!canSymlink)("refuses a symlink inside the project that leads outside", async () => {
    await fs.symlink(secretFile(), path.join(root, "src", "link.ts"));
    const res = await new ExpandEngine(host).expand({ file: "src/link.ts", startLine: 1, endLine: 5 });
    expect(res.detail).toBe("outside_project");
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it("can read back a search spill parecode wrote", async () => {
    const spill = path.join(dataDir, "parecode-spill-s-1.json");
    await host.writeDataFile(spill, '{"status":"success"}\n');
    const res = await new ExpandEngine(host).expand({ file: spill, startLine: 1, endLine: 1 });
    expect(res.status).toBe("success");
    // Other files in the data folder stay out of reach.
    await fs.writeFile(path.join(dataDir, "other.json"), "{}\n");
    const other = await new ExpandEngine(host).expand({ file: path.join(dataDir, "other.json"), startLine: 1, endLine: 1 });
    expect(other.detail).toBe("outside_project");
  });
});

describe("ParecodeSearch stays inside the project", () => {
  it("searches project files", async () => {
    const res = await new SearchEngine(host).search({ pattern: "answer" });
    expect(res.status).toBe("success");
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it("refuses search roots outside the project", async () => {
    for (const p of ["..", "../outside", outside, secretFile()]) {
      const res = await new SearchEngine(host).search({ pattern: "answer", paths: [p] });
      expect(res.status).toBe("error");
      expect(res.detail).toContain("outside the project");
      expect(JSON.stringify(res)).not.toContain(SECRET);
    }
  });

  it("refuses a mix of inside and outside roots", async () => {
    const res = await new SearchEngine(host).search({ pattern: "answer", paths: ["src", "../outside"] });
    expect(res.status).toBe("error");
  });

  it.skipIf(!canSymlink)("doesn't follow a symlinked folder that leads outside", async () => {
    await fs.symlink(outside, path.join(root, "out"), "dir");
    const all = await new SearchEngine(host).search({ pattern: SECRET });
    expect(all.status).toBe("success");
    expect(all.matches ?? []).toHaveLength(0);
    const direct = await new SearchEngine(host).search({ pattern: "answer", paths: ["out"] });
    expect(direct.status).toBe("error");
  });

  it("treats a pattern starting with - as a pattern, not a ripgrep flag", async () => {
    await fs.writeFile(path.join(root, "src", "flags.txt"), "use --pre=cat here\n");
    const res = await new SearchEngine(host).search({ pattern: "--pre=cat", paths: ["src"] });
    expect(res.status).toBe("success");
    expect(res.matches?.map((m) => path.basename(m.file))).toEqual(["flags.txt"]);
  });

  it("treats a path starting with - as a path, not a ripgrep flag", async () => {
    const res = await new SearchEngine(host).search({ pattern: "answer", paths: ["--files"] });
    expect(res.status).toBe("success");
    expect(res.matches ?? []).toHaveLength(0);
  });

  it("rejects a non-numeric contextLines", async () => {
    const res = await new SearchEngine(host).search({ pattern: "answer", contextLines: "--pre=cat" as unknown as number });
    expect(res.status).toBe("error");
  });
});

describe("ParecodeEdit stays inside the project", () => {
  it("edits project files", async () => {
    const res = await new EditEngine(host).edit({ edits: [{ file: "src/a.ts", oldString: "= 1", newString: "= 2" }] });
    expect(res.results[0].status).toBe("success");
    expect(await fs.readFile(path.join(root, "src", "a.ts"), "utf-8")).toContain("= 2");
  });

  it("refuses to read or write outside the project", async () => {
    for (const file of ["../outside/secret.ts", secretFile()]) {
      const res = await new EditEngine(host).edit({ edits: [{ file, oldString: "answer", newString: "pwned" }] });
      expect(res.results[0].status).toBe("error");
      expect(res.results[0].detail).toContain("outside the project");
      expect(JSON.stringify(res)).not.toContain(SECRET);
    }
    await secretUnchanged();
  });

  it("refuses line-range ops outside the project too", async () => {
    const res = await new EditEngine(host).edit({
      edits: [{ file: secretFile(), replaceLines: [1, 1], content: "pwned", expect: "export const answer" }],
    });
    expect(res.results[0].status).toBe("error");
    expect(JSON.stringify(res)).not.toContain(SECRET);
    await secretUnchanged();
  });

  it.skipIf(!canSymlink)("refuses to edit through a symlink that leads outside", async () => {
    await fs.symlink(secretFile(), path.join(root, "src", "link.ts"));
    const res = await new EditEngine(host).edit({ edits: [{ file: "src/link.ts", oldString: "answer", newString: "pwned" }] });
    expect(res.results[0].status).toBe("error");
    expect(JSON.stringify(res)).not.toContain(SECRET);
    await secretUnchanged();
  });

  it.skipIf(!canSymlink)("refuses to edit under a symlinked folder that leads outside", async () => {
    await fs.symlink(outside, path.join(root, "out"), "dir");
    const res = await new EditEngine(host).edit({ edits: [{ file: "out/secret.ts", oldString: "answer", newString: "pwned" }] });
    expect(res.results[0].status).toBe("error");
    await secretUnchanged();
  });

  it("still edits project files when another file in the same call is refused", async () => {
    const res = await new EditEngine(host).edit({
      edits: [
        { file: "src/a.ts", oldString: "= 1", newString: "= 3" },
        { file: "../outside/secret.ts", oldString: "answer", newString: "pwned" },
      ],
    });
    const byFile = Object.fromEntries(res.results.map((r) => [r.file, r.status]));
    expect(byFile["src/a.ts"]).toBe("success");
    expect(byFile["../outside/secret.ts"]).toBe("error");
    await secretUnchanged();
  });
});

describe("ParecodeRename stays inside the project", () => {
  const rename = (args: Record<string, unknown>) =>
    new RenameEngine(host, { loadTypeScript: () => null }).rename({
      line: 1,
      name: "answer",
      newName: "result",
      ...args,
    } as never);

  it("renames inside the project", async () => {
    const res = await rename({ file: "src/a.ts" });
    expect(res.status).toBe("preview");
  });

  it("refuses an anchor file outside the project", async () => {
    for (const file of ["../outside/secret.ts", secretFile()]) {
      const res = await rename({ file });
      expect(res.status).toBe("error");
      expect(String(res.detail)).toContain("outside the project");
      expect(JSON.stringify(res)).not.toContain(SECRET);
    }
  });

  it("refuses paths outside the project", async () => {
    const res = await rename({ file: "src/a.ts", paths: ["src", "../outside"] });
    expect(res.status).toBe("error");
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it.skipIf(!canSymlink)("never writes through a symlinked folder that leads outside", async () => {
    await fs.symlink(outside, path.join(root, "out"), "dir");
    const preview = await rename({ file: "src/a.ts" });
    expect(JSON.stringify(preview)).not.toContain(SECRET);
    if (preview.status === "preview") {
      await rename({ file: "src/a.ts", apply: true, planHash: preview.planHash });
    }
    await secretUnchanged();
  });
});
