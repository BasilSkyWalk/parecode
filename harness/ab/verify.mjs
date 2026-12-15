// Checks that a "change the signature, update every call site" task was done:
// the definition has the new parameter count and every call site passes the
// expected number of arguments. Language-agnostic enough for TS and C#.

import * as fs from "node:fs/promises";
import * as path from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules", ".parecode-ab", "Library", "obj", "bin"]);

async function* walk(dir) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* walk(path.join(dir, e.name));
    } else if (e.isFile()) {
      yield path.join(dir, e.name);
    }
  }
}

// From the "(" at `open`, find the matching ")" and count top-level arguments.
// Skips string literals and nested (), [], {} and <> is ignored on purpose.
export function countArgs(src, open) {
  let depth = 0;
  let args = 0;
  let sawToken = false;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      for (i++; i < src.length && src[i] !== quote; i++) if (src[i] === "\\") i++;
      if (depth === 1) sawToken = true;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i + 2); if (i < 0) return null; i++; continue; }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      if (depth === 2) sawToken = true;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return sawToken ? args + 1 : 0;
      continue;
    }
    if (depth === 1) {
      if (c === ",") { args++; sawToken = false; continue; }
      if (!/\s/.test(c)) sawToken = true;
    }
  }
  return null;
}

export async function checkCallSites(root, check) {
  const callRe = new RegExp(`\\b${check.symbol}\\s*\\(`, "g");
  const defRe = new RegExp(check.definitionPattern);
  const sites = [];
  let definition = null;
  for (const rel of check.paths) {
    for await (const file of walk(path.join(root, rel))) {
      if (!check.extensions.some((ext) => file.endsWith(ext))) continue;
      const src = await fs.readFile(file, "utf-8");
      for (const m of src.matchAll(callRe)) {
        const open = m.index + m[0].length - 1;
        const lineStart = src.lastIndexOf("\n", m.index) + 1;
        const lineEnd = src.indexOf("\n", m.index);
        const line = src.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
        const lineNo = src.slice(0, m.index).split("\n").length;
        const entry = { file: path.relative(root, file), line: lineNo, args: countArgs(src, open) };
        if (defRe.test(line)) definition = entry;
        else if (!/^\s*(\/\/|\*)/.test(line)) sites.push(entry);
      }
    }
  }
  const wrong = sites.filter((s) => s.args !== check.expectedArgs);
  const definitionOk = definition !== null && definition.args === check.expectedArgs;
  return {
    pass: definitionOk && wrong.length === 0 && sites.length === check.expectedCallSites,
    definitionOk,
    callSites: sites.length,
    expectedCallSites: check.expectedCallSites,
    updated: sites.length - wrong.length,
    missed: wrong.map((s) => `${s.file}:${s.line}`),
  };
}
