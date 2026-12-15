/**
 * Lightweight, dependency-free lexical scanner used by ParecodeRename.
 *
 * It does not parse; it only knows each language's comment and string syntax
 * well enough to tell "code" apart from "strings and comments", including code
 * embedded in strings via interpolation (`${x}` in JS/Kotlin/Dart, `{x}` in
 * Python f-strings, `#{x}` in Ruby, `\(x)` in Swift, `{x}` in C# `$"..."`,
 * `$x` in Kotlin/Dart/PHP double-quoted strings). Identifiers are matched as
 * whole tokens, so `fooBar` never matches `foo`.
 *
 * What it can't do is tell two different symbols with the same name apart —
 * that needs a type checker. The TypeScript path in ./typescript.ts covers
 * that for TS/JS; everything else relies on the preview + `exclude`.
 */

export type SyntaxId =
  | "js"
  | "c"
  | "java"
  | "kotlin"
  | "scala"
  | "csharp"
  | "go"
  | "rust"
  | "swift"
  | "dart"
  | "python"
  | "ruby"
  | "php"
  | "lua";

/**
 * A rename group is the set of files a lexical rename is allowed to touch
 * together. Languages that share symbols across file types are grouped (C and
 * C++ share headers; Java/Kotlin/Scala interoperate on the JVM).
 */
export type RenameGroup =
  | "js"
  | "c-cpp"
  | "jvm"
  | "csharp"
  | "go"
  | "rust"
  | "swift"
  | "dart"
  | "python"
  | "ruby"
  | "php"
  | "lua";

const EXTENSIONS: Record<string, { syntax: SyntaxId; group: RenameGroup }> = {};
function reg(exts: string[], syntax: SyntaxId, group: RenameGroup) {
  for (const e of exts) EXTENSIONS[e] = { syntax, group };
}
reg([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"], "js", "js");
reg([".c", ".h", ".cc", ".cpp", ".cxx", ".c++", ".hpp", ".hh", ".hxx", ".h++", ".ino"], "c", "c-cpp");
reg([".java"], "java", "jvm");
reg([".kt", ".kts"], "kotlin", "jvm");
reg([".scala", ".sc"], "scala", "jvm");
reg([".cs"], "csharp", "csharp");
reg([".go"], "go", "go");
reg([".rs"], "rust", "rust");
reg([".swift"], "swift", "swift");
reg([".dart"], "dart", "dart");
reg([".py", ".pyi"], "python", "python");
reg([".rb", ".rake"], "ruby", "ruby");
reg([".php"], "php", "php");
reg([".lua"], "lua", "lua");

export const SUPPORTED_EXTENSIONS = Object.keys(EXTENSIONS);

export function languageOf(file: string): { syntax: SyntaxId; group: RenameGroup } | null {
  const lower = file.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return null;
  return EXTENSIONS[lower.slice(dot)] ?? null;
}

export function extensionsOfGroup(group: RenameGroup): string[] {
  return Object.entries(EXTENSIONS)
    .filter(([, v]) => v.group === group)
    .map(([ext]) => ext);
}

// ---------------------------------------------------------------------------
// Identifier rules

const ID_CONTINUE = /[\p{ID_Continue}]/u;
const ID_CONTINUE_JS = /[\p{ID_Continue}$‌‍]/u;

export function isIdentChar(ch: string | undefined, syntax: SyntaxId): boolean {
  if (ch === undefined || ch === "") return false;
  return syntax === "js" ? ID_CONTINUE_JS.test(ch) : ID_CONTINUE.test(ch);
}

const IDENT_JS = /^[\p{ID_Start}$_][\p{ID_Continue}$‌‍]*$/u;
const IDENT = /^[\p{ID_Start}_][\p{ID_Continue}]*$/u;
const IDENT_RUBY = /^[\p{ID_Start}_][\p{ID_Continue}]*[?!]?$/u;

const KEYWORDS: Partial<Record<SyntaxId, string[]>> = {
  js: [
    "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do",
    "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "import", "in",
    "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
    "typeof", "var", "void", "while", "with", "yield", "let", "static", "implements", "interface",
    "package", "private", "protected", "public", "await",
  ],
  python: [
    "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue",
    "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in",
    "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
  ],
  go: [
    "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for",
    "func", "go", "goto", "if", "import", "interface", "map", "package", "range", "return", "select",
    "struct", "switch", "type", "var",
  ],
  rust: [
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern",
    "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub",
    "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe",
    "use", "where", "while",
  ],
  java: [
    "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
    "continue", "default", "do", "double", "else", "enum", "extends", "final", "finally", "float",
    "for", "goto", "if", "implements", "import", "instanceof", "int", "interface", "long", "native",
    "new", "package", "private", "protected", "public", "return", "short", "static", "strictfp",
    "super", "switch", "synchronized", "this", "throw", "throws", "transient", "try", "void",
    "volatile", "while", "true", "false", "null",
  ],
  csharp: [
    "abstract", "as", "base", "bool", "break", "byte", "case", "catch", "char", "checked", "class",
    "const", "continue", "decimal", "default", "delegate", "do", "double", "else", "enum", "event",
    "explicit", "extern", "false", "finally", "fixed", "float", "for", "foreach", "goto", "if",
    "implicit", "in", "int", "interface", "internal", "is", "lock", "long", "namespace", "new", "null",
    "object", "operator", "out", "override", "params", "private", "protected", "public", "readonly",
    "ref", "return", "sbyte", "sealed", "short", "sizeof", "stackalloc", "static", "string", "struct",
    "switch", "this", "throw", "true", "try", "typeof", "uint", "ulong", "unchecked", "unsafe",
    "ushort", "using", "virtual", "void", "volatile", "while",
  ],
  c: [
    "auto", "break", "case", "char", "const", "continue", "default", "do", "double", "else", "enum",
    "extern", "float", "for", "goto", "if", "int", "long", "register", "return", "short", "signed",
    "sizeof", "static", "struct", "switch", "typedef", "union", "unsigned", "void", "volatile",
    "while", "class", "namespace", "template", "typename", "public", "private", "protected", "virtual",
    "new", "delete", "this", "true", "false", "nullptr", "operator", "using",
  ],
};

/** Returns null when `name` is a valid identifier for the syntax, else a reason. */
export function invalidIdentifierReason(name: string, syntax: SyntaxId): string | null {
  let re = IDENT;
  if (syntax === "js") re = IDENT_JS;
  if (syntax === "ruby") re = IDENT_RUBY;
  if (!re.test(name)) return `'${name}' is not a valid identifier`;
  if (KEYWORDS[syntax]?.includes(name)) return `'${name}' is a reserved word`;
  return null;
}

// ---------------------------------------------------------------------------
// Scanner

interface Interp {
  /** Text that opens embedded code inside the string, e.g. "${". */
  open: string;
  /** Bracket that nests inside the embedded code and the one that closes it. */
  nestOpen: string;
  close: string;
  /** Doubled form that is a literal, not interpolation (e.g. "{{" in f-strings). */
  literal?: string;
}

interface StringSpec {
  /** Characters consumed by the opening delimiter (prefix + quote). */
  openLen: number;
  close: string;
  escape: boolean;
  singleLine: boolean;
  /** `""` inside a C# verbatim string is a literal quote. */
  doubledClose?: boolean;
  interp?: Interp;
  /** `$name` inside the string is code (Kotlin, Dart, PHP). */
  dollarIdent?: boolean;
}

/** Half-open [start, end) ranges of text that are not code. */
export type Range = [number, number];

const CHAR_LITERAL = /'(?:\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[0-7]{1,3}|.)|[^\\'\n])'/y;

function sticky(re: RegExp, text: string, i: number): RegExpExecArray | null {
  re.lastIndex = i;
  return re.exec(text);
}

const PY_STRING = /([rRbBuUfF]{0,2})('''|"""|'|")/y;
const RUST_RAW = /(b?r)(#*)"/y;
const SWIFT_RAW = /(#+)("""|")/y;
const CS_STRING = /(\$?@|@\$|\$)?("""|")/y;
const DART_STRING = /(r?)('''|"""|'|")/y;
const LUA_LONG = /\[(=*)\[/y;

function matchString(syntax: SyntaxId, text: string, i: number): StringSpec | null {
  const ch = text[i];
  switch (syntax) {
    case "js":
      if (ch === "'" || ch === '"') return { openLen: 1, close: ch, escape: true, singleLine: true };
      if (ch === "`")
        return { openLen: 1, close: "`", escape: true, singleLine: false, interp: { open: "${", nestOpen: "{", close: "}" } };
      return null;
    case "python": {
      const m = sticky(PY_STRING, text, i);
      if (!m) return null;
      const prefix = m[1].toLowerCase();
      if (!/^(?:|r|b|u|f|rb|br|fr|rf)$/.test(prefix)) return null;
      const quote = m[2];
      return {
        openLen: m[0].length,
        close: quote,
        escape: !prefix.includes("r"),
        singleLine: quote.length === 1,
        interp: prefix.includes("f") ? { open: "{", nestOpen: "{", close: "}", literal: "{{" } : undefined,
      };
    }
    case "rust": {
      const raw = sticky(RUST_RAW, text, i);
      if (raw) return { openLen: raw[0].length, close: '"' + raw[2], escape: false, singleLine: false };
      if (ch === "b" && text[i + 1] === '"') return { openLen: 2, close: '"', escape: true, singleLine: false };
      if (ch === '"') return { openLen: 1, close: '"', escape: true, singleLine: false };
      return charLiteral(text, i);
    }
    case "swift": {
      const raw = sticky(SWIFT_RAW, text, i);
      if (raw) return { openLen: raw[0].length, close: raw[2] + raw[1], escape: false, singleLine: raw[2].length === 1 };
      if (text.startsWith('"""', i))
        return { openLen: 3, close: '"""', escape: true, singleLine: false, interp: { open: "\\(", nestOpen: "(", close: ")" } };
      if (ch === '"')
        return { openLen: 1, close: '"', escape: true, singleLine: true, interp: { open: "\\(", nestOpen: "(", close: ")" } };
      return null;
    }
    case "csharp": {
      const m = sticky(CS_STRING, text, i);
      if (m) {
        const prefix = m[1] ?? "";
        const quote = m[2];
        const verbatim = prefix.includes("@");
        const interpolated = prefix.includes("$");
        return {
          openLen: m[0].length,
          close: quote,
          escape: !verbatim && quote.length === 1,
          singleLine: !verbatim && quote.length === 1,
          doubledClose: verbatim,
          interp: interpolated ? { open: "{", nestOpen: "{", close: "}", literal: "{{" } : undefined,
        };
      }
      return charLiteral(text, i);
    }
    case "dart": {
      const m = sticky(DART_STRING, text, i);
      if (!m) return null;
      const raw = m[1] === "r";
      return {
        openLen: m[0].length,
        close: m[2],
        escape: !raw,
        singleLine: m[2].length === 1,
        interp: raw ? undefined : { open: "${", nestOpen: "{", close: "}" },
        dollarIdent: !raw,
      };
    }
    case "kotlin":
    case "java":
    case "scala": {
      if (text.startsWith('"""', i))
        return {
          openLen: 3,
          close: '"""',
          escape: syntax === "java",
          singleLine: false,
          interp: syntax === "kotlin" ? { open: "${", nestOpen: "{", close: "}" } : undefined,
          dollarIdent: syntax === "kotlin",
        };
      if (ch === '"')
        return {
          openLen: 1,
          close: '"',
          escape: true,
          singleLine: true,
          interp: syntax === "kotlin" ? { open: "${", nestOpen: "{", close: "}" } : undefined,
          dollarIdent: syntax === "kotlin",
        };
      return charLiteral(text, i);
    }
    case "go":
      if (ch === "`") return { openLen: 1, close: "`", escape: false, singleLine: false };
      if (ch === '"') return { openLen: 1, close: '"', escape: true, singleLine: true };
      return charLiteral(text, i);
    case "c":
      if (ch === '"') return { openLen: 1, close: '"', escape: true, singleLine: true };
      return charLiteral(text, i);
    case "ruby":
      if (ch === "'") return { openLen: 1, close: "'", escape: true, singleLine: false };
      if (ch === '"' || ch === "`")
        return { openLen: 1, close: ch, escape: true, singleLine: false, interp: { open: "#{", nestOpen: "{", close: "}" } };
      return null;
    case "php":
      if (ch === "'") return { openLen: 1, close: "'", escape: true, singleLine: false };
      if (ch === '"')
        return { openLen: 1, close: '"', escape: true, singleLine: false, interp: { open: "{$", nestOpen: "{", close: "}" }, dollarIdent: true };
      return null;
    case "lua": {
      const long = sticky(LUA_LONG, text, i);
      if (long) return { openLen: long[0].length, close: "]" + long[1] + "]", escape: false, singleLine: false };
      if (ch === "'" || ch === '"') return { openLen: 1, close: ch, escape: true, singleLine: true };
      return null;
    }
  }
}

function charLiteral(text: string, i: number): StringSpec | null {
  if (text[i] !== "'") return null;
  const m = sticky(CHAR_LITERAL, text, i);
  if (!m) return null; // e.g. a Rust lifetime ('a) — not a string
  return { openLen: m[0].length - 1, close: "'", escape: true, singleLine: true };
}

interface CommentRules {
  line: string[];
  block?: [string, string];
  nested?: boolean;
}

const C_COMMENTS: CommentRules = { line: ["//"], block: ["/*", "*/"] };
const NESTED_C_COMMENTS: CommentRules = { line: ["//"], block: ["/*", "*/"], nested: true };

function commentRules(syntax: SyntaxId): CommentRules {
  switch (syntax) {
    case "rust":
    case "swift":
    case "kotlin":
    case "scala":
    case "dart":
      return NESTED_C_COMMENTS;
    case "python":
    case "ruby":
      return { line: ["#"] };
    case "php":
      return { line: ["//", "#"], block: ["/*", "*/"] };
    case "lua":
      return { line: ["--"] };
    default:
      return C_COMMENTS;
  }
}

const REGEX_PREV_CHARS = new Set("(,=:[!&|?{};+-*%<>~^");
const REGEX_PREV_WORDS = new Set([
  "return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await", "instanceof",
]);

/**
 * Returns the sorted, non-overlapping ranges of `text` that are inside
 * strings or comments for the given syntax.
 */
export function nonCodeRanges(text: string, syntax: SyntaxId): Range[] {
  const ranges: Range[] = [];
  const rules = commentRules(syntax);
  const n = text.length;
  // Each frame is a level of code; frames above the bottom are interpolations
  // inside a string that resume that string when they close.
  const frames: Array<{ depth: number; resume?: StringSpec }> = [{ depth: 0 }];
  let i = 0;
  let prevSig = ""; // last significant code char (JS regex heuristic)
  let prevWord = "";

  // Scans string content from `from`; the recorded range starts at `start`
  // (the opening delimiter, or the point where an interpolation resumed it).
  const scanString = (spec: StringSpec, start: number, from: number): void => {
    let j = from;
    while (j < n) {
      const c = text[j];
      if (spec.interp) {
        if (spec.interp.literal && text.startsWith(spec.interp.literal, j)) {
          j += spec.interp.literal.length;
          continue;
        }
        if (text.startsWith(spec.interp.open, j)) {
          // PHP's "{$" keeps the `$name` as code; others drop the opener.
          const openLen = spec.interp.open === "{$" ? 1 : spec.interp.open.length;
          ranges.push([start, j + openLen]);
          frames.push({ depth: 0, resume: spec });
          i = j + openLen;
          return;
        }
      }
      if (spec.escape && c === "\\") {
        j += 2;
        continue;
      }
      if (spec.singleLine && c === "\n") {
        ranges.push([start, j]);
        i = j;
        return;
      }
      if (text.startsWith(spec.close, j)) {
        if (spec.doubledClose && text.startsWith(spec.close + spec.close, j)) {
          j += spec.close.length * 2;
          continue;
        }
        ranges.push([start, j + spec.close.length]);
        i = j + spec.close.length;
        return;
      }
      if (spec.dollarIdent && c === "$" && /[\p{ID_Start}_]/u.test(text[j + 1] ?? "")) {
        ranges.push([start, j + 1]);
        let k = j + 1;
        while (k < n && isIdentChar(text[k], "python")) k++;
        start = k;
        j = k;
        continue;
      }
      j++;
    }
    ranges.push([start, n]);
    i = n;
  };

  while (i < n) {
    const c = text[i];
    const frame = frames[frames.length - 1];

    // Interpolation bookkeeping: nested brackets and the closer that resumes the string.
    if (frame.resume) {
      const interp = frame.resume.interp!;
      if (c === interp.nestOpen) {
        frame.depth++;
        i++;
        prevSig = c;
        continue;
      }
      if (c === interp.close) {
        if (frame.depth === 0) {
          frames.pop();
          scanString(frame.resume, i, i);
          continue;
        }
        frame.depth--;
        i++;
        prevSig = c;
        continue;
      }
    }

    // Line comments
    let isLineComment = false;
    for (const lc of rules.line) {
      if (text.startsWith(lc, i)) {
        if (lc === "#" && syntax === "php" && text[i + 1] === "[") continue; // PHP 8 attribute
        isLineComment = true;
        break;
      }
    }
    if (syntax === "lua" && text.startsWith("--", i)) {
      const long = sticky(LUA_LONG, text, i + 2);
      if (long) {
        const close = "]" + long[1] + "]";
        const end = text.indexOf(close, i + 2 + long[0].length);
        const stop = end < 0 ? n : end + close.length;
        ranges.push([i, stop]);
        i = stop;
        continue;
      }
    }
    if (syntax === "ruby" && text.startsWith("=begin", i) && (i === 0 || text[i - 1] === "\n")) {
      const end = text.indexOf("\n=end", i);
      const stop = end < 0 ? n : end + 5;
      ranges.push([i, stop]);
      i = stop;
      continue;
    }
    if (isLineComment) {
      const nl = text.indexOf("\n", i);
      const stop = nl < 0 ? n : nl;
      ranges.push([i, stop]);
      i = stop;
      continue;
    }

    // Block comments
    if (rules.block && text.startsWith(rules.block[0], i)) {
      const [open, close] = rules.block;
      let depth = 1;
      let j = i + open.length;
      while (j < n && depth > 0) {
        if (rules.nested && text.startsWith(open, j)) {
          depth++;
          j += open.length;
        } else if (text.startsWith(close, j)) {
          depth--;
          j += close.length;
        } else {
          j++;
        }
      }
      ranges.push([i, j]);
      i = j;
      continue;
    }

    // Strings (only when not glued to a preceding identifier, so `rb"` in
    // `xrb"` isn't read as a prefix)
    if (!isIdentChar(text[i - 1], syntax)) {
      const spec = matchString(syntax, text, i);
      if (spec) {
        scanString(spec, i, i + spec.openLen);
        prevSig = '"';
        continue;
      }
    }

    // JS regex literals
    if (syntax === "js" && c === "/" && (prevSig === "" || REGEX_PREV_CHARS.has(prevSig) || REGEX_PREV_WORDS.has(prevWord))) {
      let j = i + 1;
      let inClass = false;
      let ok = false;
      while (j < n && text[j] !== "\n") {
        const d = text[j];
        if (d === "\\") {
          j += 2;
          continue;
        }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) {
          ok = true;
          break;
        }
        j++;
      }
      if (ok) {
        j++;
        while (j < n && /[a-z]/i.test(text[j])) j++;
        ranges.push([i, j]);
        i = j;
        prevSig = ")";
        prevWord = "";
        continue;
      }
    }

    // Identifiers: consume whole so keyword tracking works
    if (isIdentChar(c, syntax)) {
      let j = i + 1;
      while (j < n && isIdentChar(text[j], syntax)) j++;
      prevWord = text.slice(i, j);
      prevSig = "a";
      i = j;
      continue;
    }

    if (!/\s/.test(c)) {
      prevSig = c;
      prevWord = "";
    }
    i++;
  }

  return mergeRanges(ranges);
}

function mergeRanges(ranges: Range[]): Range[] {
  const sorted = ranges.filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
  const out: Range[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

function inRanges(ranges: Range[], offset: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [a, b] = ranges[mid];
    if (offset < a) hi = mid - 1;
    else if (offset >= b) lo = mid + 1;
    else return true;
  }
  return false;
}

/** All whole-identifier occurrences of `name`, split into code and non-code. */
export function findIdentifier(
  text: string,
  name: string,
  syntax: SyntaxId,
  ranges: Range[] = nonCodeRanges(text, syntax)
): { code: number[]; other: number[] } {
  const code: number[] = [];
  const other: number[] = [];
  let from = 0;
  for (;;) {
    const idx = text.indexOf(name, from);
    if (idx < 0) break;
    from = idx + 1;
    if (isIdentChar(text[idx - 1], syntax)) continue;
    const after = text[idx + name.length];
    if (isIdentChar(after, syntax)) continue;
    if (syntax === "ruby" && !/[?!]$/.test(name) && (after === "?" || after === "!") && text[idx + name.length + 1] !== "=") {
      continue; // `valid?` is a different method from `valid`
    }
    (inRanges(ranges, idx) ? other : code).push(idx);
  }
  return { code, other };
}
