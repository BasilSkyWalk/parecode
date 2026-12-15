import * as path from "node:path";
import { createHash } from "node:crypto";
import { ToolHost } from "../adapters/base.js";
import {
  RenameGroup,
  SUPPORTED_EXTENSIONS,
  SyntaxId,
  extensionsOfGroup,
  findIdentifier,
  invalidIdentifierReason,
  isIdentChar,
  languageOf,
  nonCodeRanges,
} from "./rename/lexer.js";
import { TS_JS_EXTENSIONS, applyEdits, loadTypeScript, tsRename } from "./rename/typescript.js";
import { isOutsideProjectError } from "../infra/projectScope.js";

export interface RenameArgs {
  file: string;
  line: number;
  column?: number;
  name: string;
  newName: string;
  paths?: string[];
  engine?: "auto" | "lexical";
  apply?: boolean;
  planHash?: string;
  exclude?: string[];
}

interface SpanEdit {
  start: number;
  end: number;
  replacement: string;
}

interface FilePlan {
  file: string; // absolute
  rel: string;
  text: string;
  edits: SpanEdit[];
}

interface Plan {
  engine: "typescript" | "lexical";
  engineNote: string;
  files: FilePlan[];
  skipped: Array<{ file: string; line: number; text: string }>;
  notCovered: Array<{ file: string; occurrences: number }>;
  collisions: Array<{ file: string; line: number; text: string }>;
  newErrors?: Array<{ file: string; line: number; message: string }>;
  typeCheckNote?: string;
  blocked?: string;
}

const MAX_PREVIEW_LOCATIONS = 150;
const MAX_LIST = 20;
const MAX_LINE_CHARS = 160;

export class RenameEngine {
  private root: string;
  private loadTs: typeof loadTypeScript;

  constructor(private host: ToolHost, opts: { root?: string; loadTypeScript?: typeof loadTypeScript } = {}) {
    this.root = path.resolve(opts.root ?? host.projectRoot());
    this.loadTs = opts.loadTypeScript ?? loadTypeScript;
  }

  public async rename(args: RenameArgs): Promise<Record<string, unknown>> {
    const invalid = this.validate(args);
    if (invalid) return { status: "error", detail: invalid };
    const outside = await this.checkInsideProject(args);
    if (outside) return { status: "error", detail: outside };

    const plan = await this.plan(args);
    if ("error" in plan) return { status: "error", detail: plan.error, ...(plan.actual ? { actual: plan.actual } : {}) };

    const planHash = hashPlan(plan);
    const preview = this.preview(plan, args, planHash);

    if (!args.apply) {
      this.record(plan, 0, 0, preview);
      return preview;
    }

    if (!args.planHash) {
      return { status: "error", detail: "apply: true needs the planHash from a preview call. Preview first, check the changes, then apply." };
    }
    if (args.planHash !== planHash) {
      return {
        ...preview,
        status: "stale",
        detail: "The code changed since that preview, so the rename plan is different. Nothing was written. Check this new preview and apply with its planHash.",
      };
    }
    if (plan.blocked) {
      return { ...preview, status: "blocked", detail: plan.blocked };
    }

    // Exclusions
    const exclude = new Set(args.exclude ?? []);
    const known = new Set<string>();
    for (const f of plan.files) for (const e of f.edits) known.add(locationId(f, e));
    const unknown = [...exclude].filter((id) => !known.has(id));
    if (unknown.length > 0) {
      return { status: "error", detail: `Unknown location id(s) in exclude: ${unknown.slice(0, 5).join(", ")}. Use the ids from the preview.` };
    }
    const toWrite = plan.files
      .map((f) => ({ ...f, edits: f.edits.filter((e) => !exclude.has(locationId(f, e))) }))
      .filter((f) => f.edits.length > 0);

    const outcome = await this.commit(toWrite);
    const editsApplied = toWrite.reduce((n, f) => n + f.edits.length, 0);
    if (outcome.status !== "applied") {
      return { status: outcome.status, detail: outcome.detail, engine: plan.engine };
    }
    const result = {
      status: "applied",
      engine: plan.engine,
      oldName: args.name,
      newName: args.newName,
      filesChanged: toWrite.length,
      locationsChanged: editsApplied,
      ...(exclude.size > 0 ? { excluded: exclude.size } : {}),
      files: toWrite.map((f) => f.rel),
      ...(plan.notCovered.length > 0
        ? { notCovered: plan.notCovered, notCoveredNote: "These files mention the old name but were outside the rename; check them." }
        : {}),
    };
    this.record(plan, toWrite.length, editsApplied, result);
    return result;
  }

  private validate(args: RenameArgs): string | null {
    if (!args || typeof args.file !== "string" || typeof args.name !== "string" || typeof args.newName !== "string") {
      return "file, line, name and newName are required";
    }
    if (!Number.isInteger(args.line) || args.line < 1) return "line must be a 1-based line number";
    if (args.name === args.newName) return "newName is the same as name";
    const lang = languageOf(args.file);
    if (!lang) {
      return `Unsupported file type for rename: ${path.extname(args.file) || args.file}. Supported: ${SUPPORTED_EXTENSIONS.join(" ")}`;
    }
    const badOld = invalidIdentifierReason(args.name, lang.syntax);
    if (badOld && !badOld.includes("reserved")) return `name: ${badOld}`;
    const badNew = invalidIdentifierReason(args.newName, lang.syntax);
    if (badNew) return `newName: ${badNew}`;
    return null;
  }

  /**
   * The anchor file and every `paths` entry must be inside the project:
   * ripgrep and TypeScript read files on their own, outside the host's checks.
   */
  private async checkInsideProject(args: RenameArgs): Promise<string | null> {
    for (const p of [args.file, ...(args.paths ?? [])]) {
      try {
        await this.host.resolveProjectPath(this.abs(p));
      } catch (e) {
        if (isOutsideProjectError(e)) return (e as Error).message;
        throw e;
      }
    }
    return null;
  }

  private abs(p: string): string {
    return path.resolve(this.root, p);
  }

  private rel(p: string): string {
    const r = path.relative(this.root, p);
    return (r.startsWith("..") || path.isAbsolute(r) ? p : r).split(path.sep).join("/");
  }

  private async plan(args: RenameArgs): Promise<Plan | { error: string; actual?: string }> {
    const anchorFile = this.abs(args.file);
    const lang = languageOf(anchorFile)!;
    let anchorText: string;
    try {
      anchorText = await this.host.readFile(anchorFile);
    } catch (e) {
      return { error: `Cannot read ${args.file}: ${(e as Error).message}` };
    }

    const anchor = locateAnchor(anchorText, args.line, args.column, args.name, lang.syntax);
    if ("error" in anchor) return anchor;

    if (lang.group === "js" && args.engine !== "lexical") {
      const loaded = this.loadTs(path.dirname(anchorFile));
      if (loaded) {
        const ts = await this.planTypeScript(args, anchorFile, anchor.offset, loaded);
        if (ts) return ts;
      }
      const lex = await this.planLexical(args, lang.syntax, lang.group, anchorFile);
      if ("error" in lex) return lex;
      lex.engineNote =
        (loaded
          ? "TypeScript could not build this project, so this is a text-level rename"
          : "TypeScript isn't installed in this project, so this is a text-level rename") +
        ": strings and comments are skipped, but a different symbol with the same name would also be renamed. Check the preview. " +
        lex.engineNote;
      return lex;
    }
    return this.planLexical(args, lang.syntax, lang.group, anchorFile);
  }

  private async planTypeScript(
    args: RenameArgs,
    anchorFile: string,
    offset: number,
    loaded: NonNullable<ReturnType<typeof loadTypeScript>>
  ): Promise<Plan | { error: string } | null> {
    const listing = await this.listFiles(TS_JS_EXTENSIONS, args.paths);
    if ("error" in listing) return null;
    let outcome;
    try {
      outcome = tsRename({
        loaded,
        file: anchorFile,
        offset,
        newName: args.newName,
        root: this.root,
        listFiles: () => listing.files,
        typeCheck: true,
      });
    } catch (e) {
      this.host.log("warn", "TypeScript rename failed; falling back to lexical", { error: (e as Error).message });
      return null;
    }
    if (outcome.kind === "unavailable") return null;
    if (outcome.kind === "cannot_rename") return { error: `TypeScript can't rename this: ${outcome.detail}` };

    const byFile = new Map<string, SpanEdit[]>();
    for (const e of outcome.edits) {
      const list = byFile.get(e.file) ?? [];
      list.push({ start: e.start, end: e.end, replacement: e.replacement });
      byFile.set(e.file, list);
    }
    const files: FilePlan[] = [...byFile.entries()]
      .map(([file, edits]) => ({ file, rel: this.rel(file), text: outcome.texts.get(file)!, edits: dedupe(edits) }))
      .sort((a, b) => a.rel.localeCompare(b.rel));

    const outside = files.filter((f) => isOutside(this.root, f.file) || f.file.split(path.sep).includes("node_modules"));
    const plan: Plan = {
      engine: "typescript",
      engineNote: `TypeScript ${loaded.version} (${loaded.source === "project" ? "from the project" : "bundled with parecode's install"}), ${outcome.projectLabel}`,
      files,
      skipped: [],
      notCovered: [],
      collisions: [],
      newErrors: (outcome.newErrors ?? []).slice(0, MAX_LIST).map((e) => ({ ...e, file: this.rel(e.file) })),
      typeCheckNote: outcome.typeCheckNote,
    };
    if (outside.length > 0) {
      plan.blocked = `The rename reaches files outside the workspace or in node_modules (${outside
        .slice(0, 3)
        .map((f) => f.rel)
        .join(", ")}). Parecode won't write there; rename it by hand if that's intended.`;
    }

    // Files that mention the name but aren't in the TypeScript project
    // (other tsconfig projects, .vue/.svelte, files excluded by tsconfig).
    const mentions = await this.filesMentioning(args.name, args.paths);
    if (!("error" in mentions)) {
      for (const f of mentions) {
        if (outcome.programFiles.has(f) || byFile.has(f)) continue;
        const ext = path.extname(f).toLowerCase();
        if (![...TS_JS_EXTENSIONS, ".vue", ".svelte", ".astro"].includes(ext)) continue;
        try {
          const text = await this.host.readFile(f);
          const n = findIdentifier(text, args.name, "js").code.length;
          if (n > 0) plan.notCovered.push({ file: this.rel(f), occurrences: n });
        } catch {}
        if (plan.notCovered.length >= MAX_LIST) break;
      }
    }
    return plan;
  }

  private async planLexical(
    args: RenameArgs,
    syntax: SyntaxId,
    group: RenameGroup,
    anchorFile: string
  ): Promise<Plan | { error: string }> {
    const exts = extensionsOfGroup(group);
    const mentions = await this.filesMentioning(args.name, args.paths);
    if ("error" in mentions) return mentions;
    if (!mentions.includes(anchorFile)) mentions.push(anchorFile);

    const files: FilePlan[] = [];
    const skipped: Plan["skipped"] = [];
    const notCovered: Plan["notCovered"] = [];
    for (const file of mentions.sort()) {
      const lang = languageOf(file);
      let text: string;
      try {
        text = await this.host.readFile(file);
      } catch {
        continue;
      }
      if (!lang || !exts.includes(path.extname(file).toLowerCase())) {
        if (lang && notCovered.length < MAX_LIST) {
          const n = findIdentifier(text, args.name, lang.syntax).code.length;
          if (n > 0) notCovered.push({ file: this.rel(file), occurrences: n });
        }
        continue;
      }
      const ranges = nonCodeRanges(text, lang.syntax);
      const occ = findIdentifier(text, args.name, lang.syntax, ranges);
      for (const o of occ.other) {
        if (skipped.length >= MAX_LIST) break;
        skipped.push({ file: this.rel(file), line: lineOf(text, o), text: clip(lineText(text, o), o - lineStartOf(text, o)) });
      }
      if (occ.code.length > 0) {
        files.push({
          file,
          rel: this.rel(file),
          text,
          edits: occ.code.map((start) => ({ start, end: start + args.name.length, replacement: args.newName })),
        });
      }
    }

    // Possible clashes: the new name already used as an identifier in a file we'd touch.
    const collisions: Plan["collisions"] = [];
    for (const f of files) {
      const lang = languageOf(f.file)!;
      const hits = findIdentifier(f.text, args.newName, lang.syntax).code;
      for (const h of hits) {
        if (collisions.length >= MAX_LIST) break;
        collisions.push({ file: f.rel, line: lineOf(f.text, h), text: clip(lineText(f.text, h), h - lineStartOf(f.text, h)) });
      }
    }

    return {
      engine: "lexical",
      engineNote: `Text-level rename across ${exts.join(" ")} files${args.paths?.length ? ` under ${args.paths.join(", ")}` : ""}.`,
      files,
      skipped,
      notCovered,
      collisions,
    };
  }

  /** Files under `paths` (or the root) that contain `name` as a whole word, via ripgrep. */
  private async filesMentioning(name: string, paths?: string[]): Promise<string[] | { error: string }> {
    const rg = await this.host.resolveCommand("rg");
    if (!rg) return { error: "ripgrep not found. Run 'parecode doctor' for help." };
    const targets = paths?.length ? paths.map((p) => this.abs(p)) : [this.root];
    const { stdout, code, stderr } = await this.host.exec(
      rg,
      ["--files-with-matches", "--word-regexp", "--fixed-strings", "--no-messages", "--glob", "!**/node_modules/**", "--", name, ...targets],
      this.root
    );
    if (code !== 0 && code !== 1) return { error: `ripgrep failed (exit ${code}): ${stderr.trim().slice(0, 200)}` };
    return stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((f) => path.resolve(this.root, f));
  }

  private async listFiles(exts: string[], paths: string[] | undefined): Promise<{ files: string[] } | { error: string }> {
    const rg = await this.host.resolveCommand("rg");
    if (!rg) return { error: "ripgrep not found" };
    const targets = paths?.length ? paths.map((p) => this.abs(p)) : [this.root];
    const globs = exts.flatMap((e) => ["--glob", `*${e}`]);
    const { stdout, code } = await this.host.exec(
      rg,
      ["--files", "--no-messages", ...globs, "--glob", "!**/node_modules/**", "--", ...targets],
      this.root
    );
    if (code !== 0 && code !== 1) return { error: "ripgrep failed" };
    return {
      files: stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((f) => path.resolve(this.root, f)),
    };
  }

  private preview(plan: Plan, args: RenameArgs, planHash: string): Record<string, unknown> {
    const total = plan.files.reduce((n, f) => n + f.edits.length, 0);
    if (total === 0) {
      return {
        status: "no_changes",
        engine: plan.engine,
        engineNote: plan.engineNote,
        detail: `No code occurrences of '${args.name}' found to rename.`,
        ...(plan.skipped.length ? { skippedInStringsOrComments: plan.skipped } : {}),
      };
    }
    let shown = 0;
    const changes: Array<Record<string, unknown>> = [];
    for (const f of plan.files) {
      const byLine = new Map<number, SpanEdit[]>();
      for (const e of f.edits) {
        const ln = lineOf(f.text, e.start);
        byLine.set(ln, [...(byLine.get(ln) ?? []), e]);
      }
      for (const [, edits] of [...byLine.entries()].sort((a, b) => a[0] - b[0])) {
        if (shown >= MAX_PREVIEW_LOCATIONS) break;
        const ls = lineStartOf(f.text, edits[0].start);
        const before = lineText(f.text, edits[0].start);
        const after = applyEdits(before, edits.map((e) => ({ start: e.start - ls, end: e.end - ls, replacement: e.replacement })));
        const focus = edits[0].start - ls;
        // One entry per changed line; several renames on one line share it.
        changes.push({
          ids: edits.map((e) => locationId(f, e)),
          before: clip(before, focus),
          after: clip(after, focus),
        });
        shown += edits.length;
      }
    }
    const fileCounts = plan.files.map((f) => ({ file: f.rel, locations: f.edits.length }));
    return {
      status: plan.blocked ? "blocked" : "preview",
      engine: plan.engine,
      engineNote: plan.engineNote,
      oldName: args.name,
      newName: args.newName,
      planHash,
      filesToChange: plan.files.length,
      locationsToChange: total,
      files: fileCounts,
      changes,
      ...(shown < total ? { changesTruncated: `${total - shown} more locations not shown; they are covered by planHash` } : {}),
      ...(plan.newErrors && plan.newErrors.length ? { newErrors: plan.newErrors, newErrorsNote: "Type errors this rename would introduce (e.g. a name clash). Pick another name or fix these first." } : {}),
      ...(plan.typeCheckNote ? { typeCheckNote: plan.typeCheckNote } : {}),
      ...(plan.collisions.length ? { possibleClashes: plan.collisions, possibleClashesNote: `'${args.newName}' is already used in files this rename touches; check it doesn't clash.` } : {}),
      ...(plan.skipped.length ? { skippedInStringsOrComments: plan.skipped } : {}),
      ...(plan.notCovered.length ? { notCovered: plan.notCovered, notCoveredNote: "Mentions of the old name in files this rename won't change (other languages, or outside the TypeScript project)." } : {}),
      ...(plan.blocked ? { detail: plan.blocked } : {}),
      next: plan.blocked
        ? "Nothing can be applied."
        : `Apply with the same arguments plus apply: true and planHash: "${planHash}". Pass exclude: [ids] to leave specific locations unchanged.`,
    };
  }

  /**
   * Writes every file or none: all files are checked against the text the
   * plan was built from first, then written one by one (each write is an
   * atomic temp-file rename); if a write fails, files already written are
   * restored to their original text.
   */
  private async commit(files: FilePlan[]): Promise<{ status: "applied" | "stale" | "error"; detail?: string }> {
    for (const f of files) {
      let current: string;
      try {
        current = await this.host.readFile(f.file);
      } catch (e) {
        return { status: "error", detail: `Cannot read ${f.rel}: ${(e as Error).message}. Nothing was written.` };
      }
      if (current !== f.text) {
        return { status: "stale", detail: `${f.rel} changed since the plan was built. Nothing was written. Preview again.` };
      }
    }
    const written: FilePlan[] = [];
    for (const f of files) {
      try {
        await this.host.writeFile(f.file, applyEdits(f.text, f.edits));
        written.push(f);
      } catch (e) {
        const failedRestore: string[] = [];
        for (const w of written.reverse()) {
          try {
            await this.host.writeFile(w.file, w.text);
          } catch {
            failedRestore.push(w.rel);
          }
        }
        return {
          status: "error",
          detail:
            `Writing ${f.rel} failed (${(e as Error).message}); ` +
            (failedRestore.length
              ? `could not restore ${failedRestore.join(", ")} — check them by hand.`
              : `the ${written.length} file(s) already written were restored, so nothing changed.`),
        };
      }
    }
    return { status: "applied" };
  }

  private record(plan: Plan, filesEdited: number, editsApplied: number, response: unknown) {
    const nativeBytes = plan.files.reduce((n, f) => n + f.text.length, 0);
    this.host.recordStat({
      toolCall: "ParecodeRename",
      engine: plan.engine,
      filesEdited,
      editsApplied,
      estimatedNativeTokens: Math.ceil(nativeBytes / 4),
      actualTokens: Math.ceil(JSON.stringify(response).length / 4),
      callsBatched: Math.max(0, plan.files.reduce((n, f) => n + f.edits.length, 0) - 1),
    });
  }
}

// ---------------------------------------------------------------------------
// helpers

function locateAnchor(
  text: string,
  line: number,
  column: number | undefined,
  name: string,
  syntax: SyntaxId
): { offset: number } | { error: string; actual?: string } {
  const lines = text.split("\n");
  if (line > lines.length) return { error: `Line ${line} is past the end of the file (${lines.length} lines)` };
  let lineStart = 0;
  for (let i = 0; i < line - 1; i++) lineStart += lines[i].length + 1;
  const lineStr = lines[line - 1].replace(/\r$/, "");
  const hits: number[] = [];
  let from = 0;
  for (;;) {
    const idx = lineStr.indexOf(name, from);
    if (idx < 0) break;
    from = idx + 1;
    if (isIdentChar(lineStr[idx - 1], syntax) || isIdentChar(lineStr[idx + name.length], syntax)) continue;
    hits.push(idx);
  }
  if (hits.length === 0) {
    return { error: `'${name}' is not on line ${line} as a whole identifier`, actual: `${line}| ${lineStr}` };
  }
  let pick = hits[0];
  if (column !== undefined) {
    const col = column - 1;
    const exact = hits.find((h) => col >= h && col < h + name.length);
    if (exact === undefined) {
      return { error: `'${name}' is not at column ${column} on line ${line}`, actual: `${line}| ${lineStr}` };
    }
    pick = exact;
  }
  return { offset: lineStart + pick };
}

function lineStartOf(text: string, offset: number): number {
  return text.lastIndexOf("\n", offset - 1) + 1;
}

function lineOf(text: string, offset: number): number {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0 && i < offset; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

function lineText(text: string, offset: number): string {
  const start = lineStartOf(text, offset);
  const nl = text.indexOf("\n", offset);
  return text.slice(start, nl < 0 ? text.length : nl).replace(/\r$/, "");
}

/** Trims long lines to a window around `focus`, keeping previews small. */
function clip(line: string, focus: number): string {
  const trimmed = line.trimStart();
  const lead = line.length - trimmed.length;
  focus = Math.max(0, focus - lead);
  if (trimmed.length <= MAX_LINE_CHARS) return trimmed;
  const half = Math.floor(MAX_LINE_CHARS / 2);
  const from = Math.max(0, Math.min(focus - half, trimmed.length - MAX_LINE_CHARS));
  return (from > 0 ? "…" : "") + trimmed.slice(from, from + MAX_LINE_CHARS) + (from + MAX_LINE_CHARS < trimmed.length ? "…" : "");
}

function locationId(f: FilePlan, e: SpanEdit): string {
  const ls = lineStartOf(f.text, e.start);
  return `${f.rel}:${lineOf(f.text, e.start)}:${e.start - ls + 1}`;
}

function dedupe(edits: SpanEdit[]): SpanEdit[] {
  const seen = new Set<string>();
  return edits
    .filter((e) => {
      const k = `${e.start}:${e.end}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.start - b.start);
}

function isOutside(root: string, file: string): boolean {
  const r = path.relative(root, file);
  return r.startsWith("..") || path.isAbsolute(r);
}

function hashPlan(plan: Plan): string {
  const h = createHash("sha256");
  h.update(plan.engine);
  for (const f of plan.files) {
    h.update(`\0${f.rel}\0`);
    h.update(createHash("sha256").update(f.text).digest("hex"));
    for (const e of f.edits) h.update(`${e.start}:${e.end}:${e.replacement};`);
  }
  return h.digest("hex").slice(0, 16);
}
