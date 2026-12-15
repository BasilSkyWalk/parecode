import { createRequire } from "node:module";
import * as path from "node:path";
import * as fs from "node:fs";

/**
 * TypeScript-language-service rename for TS/JS files.
 *
 * Parecode does not ship TypeScript (it is ~24 MB). It loads the compiler the
 * project already has in node_modules — the same one its `tsc` uses — and only
 * falls back to a copy resolvable from Parecode's own install. When neither
 * exists the caller falls back to the lexical engine.
 */

// Minimal structural view of the parts of the `typescript` module we use, so
// this file compiles without TypeScript being a runtime dependency.
type TS = any;

export interface LoadedTypeScript {
  ts: TS;
  version: string;
  source: "project" | "parecode";
}

export function loadTypeScript(fromDir: string): LoadedTypeScript | null {
  const tryLoad = (req: NodeRequire, source: LoadedTypeScript["source"]): LoadedTypeScript | null => {
    try {
      const ts = req("typescript");
      if (typeof ts?.createLanguageService !== "function" || typeof ts?.findConfigFile !== "function") return null;
      return { ts, version: String(ts.version ?? "unknown"), source };
    } catch {
      return null;
    }
  };
  return (
    tryLoad(createRequire(path.join(fromDir, "__parecode_rename__.js")), "project") ??
    tryLoad(createRequire(import.meta.url), "parecode")
  );
}

export interface TsRenameEdit {
  file: string; // absolute, OS path separators
  start: number;
  end: number;
  replacement: string;
}

export interface TsRenameResult {
  kind: "ok";
  edits: TsRenameEdit[];
  /** Original text of each touched file, as the language service saw it. */
  texts: Map<string, string>;
  /** Absolute paths of every source file in the program. */
  programFiles: Set<string>;
  projectLabel: string;
  newErrors?: Array<{ file: string; line: number; message: string }>;
  typeCheck: "checked" | "skipped";
  typeCheckNote?: string;
}

export type TsRenameOutcome =
  | TsRenameResult
  | { kind: "cannot_rename"; detail: string }
  | { kind: "unavailable"; detail: string };

const JS_TS_GLOBS = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
const MAX_TYPECHECK_FILES = 40;

function toTsPath(p: string): string {
  return p.split(path.sep).join("/");
}

function fromTsPath(p: string): string {
  return path.resolve(p);
}

/**
 * Picks the compiler options and file list for the project containing `file`:
 * the nearest tsconfig.json / jsconfig.json (following one level of project
 * references for solution-style configs), else an inferred project of every
 * TS/JS file under `root`.
 */
function resolveProject(
  ts: TS,
  file: string,
  root: string,
  listFiles: () => string[]
): { options: any; fileNames: string[]; label: string } {
  const sys = ts.sys;
  const tsFile = toTsPath(file);
  const configPath: string | undefined =
    ts.findConfigFile(path.dirname(file), sys.fileExists, "tsconfig.json") ??
    ts.findConfigFile(path.dirname(file), sys.fileExists, "jsconfig.json");

  const parse = (cfgPath: string) => {
    const read = ts.readConfigFile(cfgPath, sys.readFile);
    if (read.error) return null;
    return ts.parseJsonConfigFileContent(read.config, sys, path.dirname(cfgPath), undefined, cfgPath);
  };

  if (configPath) {
    const parsed = parse(configPath);
    if (parsed) {
      const names: string[] = parsed.fileNames.map((f: string) => toTsPath(path.resolve(f)));
      if (names.includes(tsFile)) {
        return { options: parsed.options, fileNames: names, label: toTsPath(path.relative(root, configPath) || configPath) };
      }
      for (const ref of parsed.projectReferences ?? []) {
        let refPath: string = ref.path;
        if (!refPath.endsWith(".json")) refPath = path.join(refPath, "tsconfig.json");
        const sub = parse(refPath);
        if (!sub) continue;
        const subNames: string[] = sub.fileNames.map((f: string) => toTsPath(path.resolve(f)));
        if (subNames.includes(tsFile)) {
          return { options: sub.options, fileNames: subNames, label: toTsPath(path.relative(root, path.resolve(refPath)) || refPath) };
        }
      }
    }
  }

  return {
    options: { allowJs: true, checkJs: false, jsx: ts.JsxEmit?.Preserve ?? 1, noEmit: true, skipLibCheck: true },
    fileNames: listFiles().map((f) => toTsPath(f)),
    label: "inferred project (no tsconfig.json includes this file)",
  };
}

export function tsRename(args: {
  loaded: LoadedTypeScript;
  file: string;
  offset: number;
  newName: string;
  root: string;
  listFiles: () => string[];
  typeCheck: boolean;
}): TsRenameOutcome {
  const { ts } = args.loaded;
  const root = path.resolve(args.root);
  const project = resolveProject(ts, args.file, root, args.listFiles);
  const fileSet = new Set(project.fileNames);
  const anchor = toTsPath(args.file);
  if (!fileSet.has(anchor)) {
    project.fileNames.push(anchor);
    fileSet.add(anchor);
  }

  const texts = new Map<string, string>(); // ts path -> text from disk
  const overrides = new Map<string, string>(); // ts path -> edited text (type check pass)
  const readText = (f: string): string | undefined => {
    if (overrides.has(f)) return overrides.get(f);
    if (texts.has(f)) return texts.get(f);
    try {
      const t = fs.readFileSync(f, "utf-8");
      texts.set(f, t);
      return t;
    } catch {
      return undefined;
    }
  };

  const host = {
    getCompilationSettings: () => project.options,
    getScriptFileNames: () => project.fileNames,
    getScriptVersion: (f: string) => (overrides.has(f) ? "1" : "0"),
    getScriptSnapshot: (f: string) => {
      const t = readText(f);
      return t === undefined ? undefined : ts.ScriptSnapshot.fromString(t);
    },
    getCurrentDirectory: () => root,
    getDefaultLibFileName: (o: any) => ts.getDefaultLibFilePath(o),
    fileExists: (f: string) => ts.sys.fileExists(f),
    readFile: (f: string) => readText(f),
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
  };

  let service: any;
  try {
    service = ts.createLanguageService(host, ts.createDocumentRegistry());
  } catch (e) {
    return { kind: "unavailable", detail: `TypeScript language service failed to start: ${(e as Error).message}` };
  }

  // Renaming from a use of an imported binding would only rename the local
  // import alias (`import { a as b }`). Agents mean the symbol itself, so start
  // from its declaration when that is in the workspace and has the same name.
  let renameFile = anchor;
  let renamePos = args.offset;
  const anchorText = readText(anchor) ?? "";
  const oldName = anchorText.slice(args.offset).match(/^[\p{ID_Continue}$\u200c\u200d]+/u)?.[0] ?? "";
  try {
    const defs: any[] = service.getDefinitionAtPosition(anchor, args.offset) ?? [];
    const def = defs.find((d) => {
      const abs = fromTsPath(d.fileName);
      if (!project.fileNames.includes(d.fileName) || abs.split(path.sep).includes("node_modules")) return false;
      const t = readText(d.fileName);
      return t !== undefined && t.slice(d.textSpan.start, d.textSpan.start + d.textSpan.length) === oldName;
    });
    if (def) {
      renameFile = def.fileName;
      renamePos = def.textSpan.start;
    }
  } catch {
    // keep the anchor position
  }

  const info = service.getRenameInfo(renameFile, renamePos, { allowRenameOfImportPath: false });
  if (!info?.canRename) {
    return { kind: "cannot_rename", detail: info?.localizedErrorMessage ?? "TypeScript cannot rename this element" };
  }

  const locations: any[] =
    service.findRenameLocations(renameFile, renamePos, false, false, { providePrefixAndSuffixTextForRename: true }) ?? [];
  if (locations.length === 0) {
    return { kind: "cannot_rename", detail: "TypeScript found no rename locations for this element" };
  }

  const edits: TsRenameEdit[] = [];
  const outTexts = new Map<string, string>();
  for (const loc of locations) {
    const text = readText(loc.fileName);
    if (text === undefined) continue;
    const abs = fromTsPath(loc.fileName);
    outTexts.set(abs, texts.get(loc.fileName) ?? text);
    edits.push({
      file: abs,
      start: loc.textSpan.start,
      end: loc.textSpan.start + loc.textSpan.length,
      replacement: (loc.prefixText ?? "") + args.newName + (loc.suffixText ?? ""),
    });
  }

  const result: TsRenameResult = {
    kind: "ok",
    edits,
    texts: outTexts,
    programFiles: new Set(project.fileNames.map(fromTsPath)),
    projectLabel: project.label,
    typeCheck: "skipped",
  };

  if (!args.typeCheck) return result;
  const touched = [...new Set(locations.map((l) => l.fileName as string))];
  if (touched.length > MAX_TYPECHECK_FILES) {
    result.typeCheckNote = `type check skipped: ${touched.length} files exceed the ${MAX_TYPECHECK_FILES}-file limit`;
    return result;
  }

  try {
    const diagKey = (d: any, oldToNew?: [string, string]) => {
      let msg = ts.flattenDiagnosticMessageText(d.messageText, "\n") as string;
      if (oldToNew) msg = msg.split(oldToNew[1]).join(oldToNew[0]);
      return `${d.file?.fileName ?? ""}|${d.code}|${msg}`;
    };
    const collect = () => touched.flatMap((f) => [...service.getSyntacticDiagnostics(f), ...service.getSemanticDiagnostics(f)]);

    const before = new Map<string, number>();
    for (const d of collect()) before.set(diagKey(d), (before.get(diagKey(d)) ?? 0) + 1);

    for (const f of touched) {
      const abs = fromTsPath(f);
      overrides.set(f, applyEdits(outTexts.get(abs)!, edits.filter((e) => e.file === abs)));
    }
    const newErrors: TsRenameResult["newErrors"] = [];
    for (const d of collect()) {
      const key = diagKey(d, [oldName, args.newName]);
      const left = before.get(key) ?? 0;
      if (left > 0) {
        before.set(key, left - 1);
        continue;
      }
      if (d.category !== ts.DiagnosticCategory.Error) continue;
      const line = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0;
      newErrors.push({
        file: d.file ? fromTsPath(d.file.fileName) : "",
        line,
        message: ts.flattenDiagnosticMessageText(d.messageText, " "),
      });
    }
    result.newErrors = newErrors;
    result.typeCheck = "checked";
  } catch (e) {
    result.typeCheckNote = `type check failed to run: ${(e as Error).message}`;
  } finally {
    overrides.clear();
  }
  return result;
}

/** Applies non-overlapping span edits to `text`. */
export function applyEdits(text: string, edits: Array<{ start: number; end: number; replacement: string }>): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of sorted) out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  return out;
}

export const TS_JS_EXTENSIONS = JS_TS_GLOBS.map((e) => "." + e);
