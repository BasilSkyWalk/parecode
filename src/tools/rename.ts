import { ToolSpec } from "../adapters/base.js";

export const ParecodeRenameToolSpec: ToolSpec = {
  name: "ParecodeRename",
  description:
    "Rename a symbol (function, variable, class, method, type…) everywhere it's used, across files, in two calls: " +
    "preview, then apply. Use instead of searching for call sites and editing each one. Point at any occurrence " +
    "with file + line (+ column if the name appears twice on that line). TS/JS uses the project's own TypeScript " +
    "compiler, so only that symbol's real references change (imports, re-exports, shorthand properties) — not " +
    "same-named things, strings or comments — and the preview lists any type errors the rename would cause. Other " +
    "languages (Python, Go, Rust, Java/Kotlin, C/C++, C#, Swift, Dart, Ruby, PHP, Lua) get a text-level rename: " +
    "whole identifiers only, strings and comments skipped, but same-named symbols are also hit — check the preview " +
    "and drop wrong ones with `exclude`. Apply needs the preview's `planHash`; if the code changed since, nothing " +
    "is written and a fresh preview comes back. All files are written or none.",
  inputSchema: {
    type: "object",
    properties: {
      file: {
        type: "string",
        description: "File containing an occurrence of the symbol (absolute or relative to the working directory).",
      },
      line: {
        type: "number",
        description: "1-based line of that occurrence, e.g. a line ParecodeSearch returned.",
      },
      column: {
        type: "number",
        description: "1-based column of the occurrence. Only needed when the name appears more than once on the line.",
      },
      name: {
        type: "string",
        description: "Current name of the symbol.",
      },
      newName: {
        type: "string",
        description: "New name. Must be a valid identifier for the language and not a reserved word.",
      },
      paths: {
        type: "array",
        items: { type: "string" },
        description: "Directories or files to limit the rename to. Defaults to the whole working directory.",
      },
      engine: {
        type: "string",
        enum: ["auto", "lexical"],
        description: "'auto' (default) uses TypeScript for TS/JS when the project has it. 'lexical' forces the text-level rename.",
      },
      apply: {
        type: "boolean",
        description: "Omit or false to preview (nothing is written). true to write; needs planHash.",
      },
      planHash: {
        type: "string",
        description: "The planHash returned by the preview. Required with apply: true.",
      },
      exclude: {
        type: "array",
        items: { type: "string" },
        description: "Location ids from the preview's `changes[].ids` to leave unchanged when applying.",
      },
    },
    required: ["file", "line", "name", "newName"],
  },
};
