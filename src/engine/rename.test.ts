import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { dir } from "tmp-promise";
import fs from "node:fs/promises";
import path from "node:path";
import { RenameEngine } from "./rename.js";
import { CliAdapter } from "../adapters/cli.js";

let root: string;
let cleanup: () => Promise<void>;

async function write(rel: string, text: string) {
  const p = path.join(root, rel);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, text, "utf-8");
}
const read = (rel: string) => fs.readFile(path.join(root, rel), "utf-8");

function engine(host = new CliAdapter({ projectRoot: root })) {
  return new RenameEngine(host, { root });
}

beforeEach(async () => {
  const tmp = await dir({ unsafeCleanup: true });
  root = tmp.path;
  cleanup = tmp.cleanup;
});
afterEach(async () => {
  await cleanup();
});

async function tsProject() {
  await write(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { strict: true, module: "NodeNext", moduleResolution: "NodeNext", target: "ES2022", noEmit: true }, include: ["src"] })
  );
  await write(
    "src/math.ts",
    ["// add two numbers", "export function add(a: number, b: number): number {", "  return a + b;", "}", 'export const label = "add";', ""].join("\n")
  );
  await write(
    "src/main.ts",
    [
      'import { add } from "./math.js";',
      "const total = add(1, 2);",
      "const ops = { add };",
      "function other() { const add = 5; return add; }",
      "console.log(`${add(3, 4)} add`, total, ops, other());",
      "",
    ].join("\n")
  );
  await write("src/unrelated.ts", "export function add(x: string) { return x; }\n");
}

describe("RenameEngine — TypeScript", { timeout: 60000 }, () => {
  it("previews without writing, then applies across files", async () => {
    await tsProject();
    const e = engine();
    const before = await read("src/main.ts");
    const preview: any = await e.rename({ file: "src/main.ts", line: 2, name: "add", newName: "addNumbers" });

    expect(preview.status).toBe("preview");
    expect(preview.engine).toBe("typescript");
    expect(preview.filesToChange).toBe(2);
    expect(preview.locationsToChange).toBe(5);
    expect(preview.newErrors).toBeUndefined();
    expect(await read("src/main.ts")).toBe(before);

    const applied: any = await e.rename({ file: "src/main.ts", line: 2, name: "add", newName: "addNumbers", apply: true, planHash: preview.planHash });
    expect(applied.status).toBe("applied");
    expect(applied.filesChanged).toBe(2);

    const main = await read("src/main.ts");
    expect(main).toContain('import { addNumbers } from "./math.js";');
    expect(main).toContain("const total = addNumbers(1, 2);");
    expect(main).toContain("const ops = { add: addNumbers };"); // object keeps its property name
    expect(main).toContain("const add = 5; return add;"); // shadowing local untouched
    expect(main).toContain("`${addNumbers(3, 4)} add`"); // template text untouched
    const math = await read("src/math.ts");
    expect(math).toContain("export function addNumbers(");
    expect(math).toContain("// add two numbers");
    expect(math).toContain('label = "add"');
    expect(await read("src/unrelated.ts")).toContain("export function add(");
  });

  it("reports type errors the rename would introduce", async () => {
    await tsProject();
    const preview: any = await engine().rename({ file: "src/math.ts", line: 2, name: "add", newName: "total" });
    expect(preview.status).toBe("preview");
    expect(preview.newErrors.length).toBeGreaterThan(0);
    expect(preview.newErrors[0].file).toBe("src/main.ts");
  });

  it("refuses apply without a planHash, and on a stale plan writes nothing", async () => {
    await tsProject();
    const e = engine();
    const noHash: any = await e.rename({ file: "src/math.ts", line: 2, name: "add", newName: "sum", apply: true });
    expect(noHash.status).toBe("error");

    const preview: any = await e.rename({ file: "src/math.ts", line: 2, name: "add", newName: "sum" });
    await write("src/extra.ts", 'import { add } from "./math.js";\nexport const two = add(1, 1);\n');
    const stale: any = await e.rename({ file: "src/math.ts", line: 2, name: "add", newName: "sum", apply: true, planHash: preview.planHash });
    expect(stale.status).toBe("stale");
    expect(stale.planHash).not.toBe(preview.planHash);
    expect(await read("src/math.ts")).toContain("export function add(");
  });

  it("honours exclude ids", async () => {
    await tsProject();
    const e = engine();
    const preview: any = await e.rename({ file: "src/math.ts", line: 2, name: "add", newName: "sum" });
    const id = preview.changes.flatMap((c: any) => c.ids).find((x: string) => x.startsWith("src/main.ts:5:"));
    expect(id).toBeDefined();
    const applied: any = await e.rename({ file: "src/math.ts", line: 2, name: "add", newName: "sum", apply: true, planHash: preview.planHash, exclude: [id] });
    expect(applied.status).toBe("applied");
    expect(applied.excluded).toBe(1);
    expect(await read("src/main.ts")).toContain("`${add(3, 4)} add`");

    const bad: any = await e.rename({ file: "src/math.ts", line: 2, name: "sum", newName: "plus", apply: true, planHash: "x", exclude: ["nope:1:1"] });
    expect(bad.status).toBe("stale");
  });

  it("explains a bad anchor", async () => {
    await tsProject();
    const r: any = await engine().rename({ file: "src/math.ts", line: 3, name: "add", newName: "sum" });
    expect(r.status).toBe("error");
    expect(r.actual).toBe("3|   return a + b;");
  });

  it("rejects invalid new names", async () => {
    await tsProject();
    const r: any = await engine().rename({ file: "src/math.ts", line: 2, name: "add", newName: "class" });
    expect(r.status).toBe("error");
    expect(r.detail).toMatch(/reserved/);
  });

  it("lexical engine on TS renames every same-named identifier and lists possible clashes", async () => {
    await tsProject();
    const preview: any = await engine().rename({ file: "src/math.ts", line: 2, name: "add", newName: "sum", engine: "lexical" });
    expect(preview.engine).toBe("lexical");
    // includes the unrelated function and the shadowing local: that's the documented limit
    expect(preview.files.map((f: any) => f.file)).toContain("src/unrelated.ts");
    expect(preview.skippedInStringsOrComments.length).toBeGreaterThan(0);
  });
});

describe("RenameEngine — TypeScript availability", { timeout: 60000 }, () => {
  it("handles plain JS with no tsconfig as an inferred project", async () => {
    await write("lib/a.js", "export function greet(n) { return 'greet ' + n; }\n");
    await write("lib/b.mjs", "import { greet } from './a.js';\nconsole.log(greet('x'));\n");
    const preview: any = await engine().rename({ file: "lib/a.js", line: 1, name: "greet", newName: "welcome" });
    expect(preview.engine).toBe("typescript");
    expect(preview.engineNote).toMatch(/inferred project/);
    expect(preview.locationsToChange).toBe(3);
  });

  it("falls back to the text-level rename when the project has no TypeScript", async () => {
    await tsProject();
    const e = new RenameEngine(new CliAdapter({ projectRoot: root }), { root, loadTypeScript: () => null });
    const preview: any = await e.rename({ file: "src/math.ts", line: 2, name: "add", newName: "sum" });
    expect(preview.engine).toBe("lexical");
    expect(preview.engineNote).toMatch(/TypeScript isn't installed/);
  });
});

describe("RenameEngine — TypeScript projects", { timeout: 60000 }, () => {
  it("follows a solution-style tsconfig to the referenced project, and lists files outside it", async () => {
    await write("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./core" }] }));
    await write("core/tsconfig.json", JSON.stringify({ compilerOptions: { composite: true, strict: true }, include: ["*.ts"] }));
    await write("core/lib.ts", "export const limit = 3;\nexport const twice = limit * 2;\n");
    await write("scripts/use.ts", "import { limit } from '../core/lib';\nconsole.log(limit);\n");
    const preview: any = await engine().rename({ file: "core/lib.ts", line: 1, name: "limit", newName: "maxItems" });
    expect(preview.engineNote).toMatch(/core\/tsconfig.json/);
    expect(preview.locationsToChange).toBe(2);
    expect(preview.notCovered).toEqual([{ file: "scripts/use.ts", occurrences: 2 }]);
  });

  it("can't rename something TypeScript says isn't renamable", async () => {
    await write("tsconfig.json", JSON.stringify({ compilerOptions: { strict: true }, include: ["*.ts"] }));
    await write("a.ts", "const n: number = Math.max(1, 2);\nexport { n };\n");
    const r: any = await engine().rename({ file: "a.ts", line: 1, name: "max", newName: "biggest" });
    expect(r.status).toBe("error");
    expect(r.detail).toMatch(/TypeScript can't rename/);
  });
});

describe("RenameEngine — lexical languages", { timeout: 30000 }, () => {
  it("renames a Python function across files, skipping strings and comments", async () => {
    await write("pkg/util.py", 'def load_rows(path):\n    """load_rows reads a file"""\n    return open(path)\n');
    await write("pkg/app.py", "from pkg.util import load_rows\n\n# call load_rows\nrows = load_rows('x')\nmsg = f'{load_rows} done'\n");
    await write("tools/main.go", "package main\nfunc load_rows() {}\n");
    const e = engine();
    const preview: any = await e.rename({ file: "pkg/util.py", line: 1, name: "load_rows", newName: "read_rows" });
    expect(preview.status).toBe("preview");
    expect(preview.engine).toBe("lexical");
    expect(preview.locationsToChange).toBe(4);
    expect(preview.skippedInStringsOrComments.map((s: any) => `${s.file}:${s.line}`)).toEqual(["pkg/app.py:3", "pkg/util.py:2"]);
    expect(preview.notCovered).toEqual([{ file: "tools/main.go", occurrences: 1 }]);

    const applied: any = await e.rename({ file: "pkg/util.py", line: 1, name: "load_rows", newName: "read_rows", apply: true, planHash: preview.planHash });
    expect(applied.status).toBe("applied");
    expect(await read("pkg/app.py")).toBe("from pkg.util import read_rows\n\n# call load_rows\nrows = read_rows('x')\nmsg = f'{read_rows} done'\n");
    expect(await read("pkg/util.py")).toContain('"""load_rows reads a file"""');
    expect(await read("tools/main.go")).toContain("func load_rows()");
  });

  it("keeps CRLF line endings", async () => {
    await write("a.go", "package a\r\n\r\nfunc oldName() int { return 1 }\r\n\r\nvar x = oldName()\r\n");
    const e = engine();
    const preview: any = await e.rename({ file: "a.go", line: 3, name: "oldName", newName: "newName" });
    const applied: any = await e.rename({ file: "a.go", line: 3, name: "oldName", newName: "newName", apply: true, planHash: preview.planHash });
    expect(applied.status).toBe("applied");
    expect(await read("a.go")).toBe("package a\r\n\r\nfunc newName() int { return 1 }\r\n\r\nvar x = newName()\r\n");
  });

  it("rolls back already-written files when a later write fails", async () => {
    await write("a.rs", "fn helper() {}\n");
    await write("b.rs", "fn main() { helper(); }\n");
    const host = new CliAdapter({ projectRoot: root });
    const realWrite = host.writeFile.bind(host);
    let calls = 0;
    host.writeFile = async (p: string, c: string) => {
      calls++;
      if (calls === 2) throw new Error("disk full");
      return realWrite(p, c);
    };
    const e = new RenameEngine(host, { root });
    const preview: any = await e.rename({ file: "a.rs", line: 1, name: "helper", newName: "assist" });
    const r: any = await e.rename({ file: "a.rs", line: 1, name: "helper", newName: "assist", apply: true, planHash: preview.planHash });
    expect(r.status).toBe("error");
    expect(r.detail).toMatch(/restored/);
    expect(await read("a.rs")).toBe("fn helper() {}\n");
    expect(await read("b.rs")).toBe("fn main() { helper(); }\n");
  });

  it("uses column to pick between two names on one line, and limits scope with paths", async () => {
    await write("a/x.py", "def f(n): return n\nf(f(1))\n");
    await write("b/y.py", "from a.x import f\nf(2)\n");
    const e = engine();
    const wrongCol: any = await e.rename({ file: "a/x.py", line: 2, column: 4, name: "f", newName: "g" });
    expect(wrongCol.status).toBe("error");
    const scoped: any = await e.rename({ file: "a/x.py", line: 2, column: 3, name: "f", newName: "g", paths: ["a"] });
    expect(scoped.files).toEqual([{ file: "a/x.py", locations: 3 }]);
  });

  it("reports when nothing in code matches, and bad lines", async () => {
    await write("m.lua", "-- helper\nlocal s = 'helper'\nlocal helper = 1\n");
    const e = engine();
    const past: any = await e.rename({ file: "m.lua", line: 40, name: "helper", newName: "aid" });
    expect(past.detail).toMatch(/past the end/);
    const same: any = await e.rename({ file: "m.lua", line: 3, name: "helper", newName: "helper" });
    expect(same.status).toBe("error");
    await write("n.lua", "-- helper\nlocal s = 'helper'\n");
    const none: any = await e.rename({ file: "n.lua", line: 1, column: 4, name: "helper", newName: "aid", paths: ["n.lua"] });
    expect(none.status).toBe("no_changes");
    expect(none.skippedInStringsOrComments).toHaveLength(2);
  });

  it("clips very long lines in the preview", async () => {
    const long = "x = [" + Array.from({ length: 80 }, (_, i) => `v${i}`).join(", ") + ", target]\ntarget = 1\n";
    await write("long.py", long);
    const preview: any = await engine().rename({ file: "long.py", line: 2, name: "target", newName: "goal" });
    const first = preview.changes[0];
    expect(first.before.length).toBeLessThanOrEqual(162);
    expect(first.after).toContain("goal");
  });

  it("refuses unsupported file types", async () => {
    await write("notes.md", "foo\n");
    const r: any = await engine().rename({ file: "notes.md", line: 1, name: "foo", newName: "bar" });
    expect(r.status).toBe("error");
    expect(r.detail).toMatch(/Unsupported file type/);
  });
});
