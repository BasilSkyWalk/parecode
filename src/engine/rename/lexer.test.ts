import { describe, it, expect } from "vitest";
import { findIdentifier, invalidIdentifierReason, languageOf, SyntaxId } from "./lexer.js";

/** Returns the code occurrences as "line:col" and the non-code ones separately. */
function occ(text: string, name: string, syntax: SyntaxId) {
  const where = (o: number) => {
    const before = text.slice(0, o);
    const line = before.split("\n").length;
    const col = o - before.lastIndexOf("\n");
    return `${line}:${col}`;
  };
  const r = findIdentifier(text, name, syntax);
  return { code: r.code.map(where), other: r.other.map(where) };
}

describe("rename lexer", () => {
  it("maps extensions to languages and groups", () => {
    expect(languageOf("a/b.tsx")).toEqual({ syntax: "js", group: "js" });
    expect(languageOf("x.HPP")).toEqual({ syntax: "c", group: "c-cpp" });
    expect(languageOf("x.kt")?.group).toBe("jvm");
    expect(languageOf("README.md")).toBeNull();
  });

  it("matches whole identifiers only", () => {
    const r = occ("foo(fooBar, barfoo, foo_1, $foo, foo$)\n", "foo", "js");
    expect(r.code).toEqual(["1:1"]);
    expect(occ("$foo + foo\n", "$foo", "js").code).toEqual(["1:1"]);
  });

  it("JS: skips strings, comments and regexes but sees template interpolation", () => {
    const src = [
      "// foo in a comment",
      "const a = 'foo' + \"foo\"; /* foo */",
      "const t = `foo ${foo + `${foo}`} foo`;",
      "const re = /foo'/g; foo(re);",
      "const d = x / foo / 2;",
    ].join("\n");
    const r = occ(src, "foo", "js");
    expect(r.code).toEqual(["3:18", "3:27", "4:21", "5:15"]);
    expect(r.other).toEqual(["1:4", "2:12", "2:20", "2:29", "3:12", "3:34", "4:13"]);
  });

  it("Python: f-string fields are code, the rest of the string is not", () => {
    const src = [
      "# foo",
      "x = f'{foo} and {{foo}}'",
      "y = rb'foo' + '''foo",
      "foo'''",
      "foo(x)",
    ].join("\n");
    const r = occ(src, "foo", "python");
    expect(r.code).toEqual(["2:8", "5:1"]);
    expect(r.other).toEqual(["1:3", "2:19", "3:8", "3:18", "4:1"]);
  });

  it("Rust: lifetimes are not strings; raw strings and nested comments are", () => {
    const src = [
      "fn foo<'a>(x: &'a str) -> &'a str { x }",
      "let s = r#\"foo \"quoted\" foo\"#; let c = 'f';",
      "/* outer /* foo */ foo */ foo();",
    ].join("\n");
    const r = occ(src, "foo", "rust");
    expect(r.code).toEqual(["1:4", "3:27"]);
    expect(r.other).toEqual(["2:12", "2:25", "3:13", "3:20"]);
  });

  it("Go: backtick raw strings", () => {
    const r = occ("s := `foo\nfoo` + foo\n", "foo", "go");
    expect(r.code).toEqual(["2:8"]);
    expect(r.other).toEqual(["1:7", "2:1"]);
  });

  it("C#: verbatim and interpolated strings", () => {
    const r = occ('var s = @"foo ""q"" foo" + $"{foo} foo";\n', "foo", "csharp");
    expect(r.code).toEqual(["1:31"]);
    expect(r.other).toEqual(["1:11", "1:21", "1:36"]);
  });

  it("Kotlin, Swift, Ruby and PHP string interpolation", () => {
    expect(occ('val s = "$foo ${foo} foo"\n', "foo", "kotlin").code).toEqual(["1:11", "1:17"]);
    expect(occ('let s = "\\(foo) foo"\n', "foo", "swift").code).toEqual(["1:12"]);
    expect(occ('s = "#{foo} foo" # foo\n', "foo", "ruby").code).toEqual(["1:8"]);
    expect(occ('<?php $s = "$foo {$foo} foo"; # foo\n#[Attr] function foo() {}\n', "foo", "php").code).toEqual([
      "1:14",
      "1:20",
      "2:18",
    ]);
  });

  it("Ruby: a trailing ? or ! makes a different method", () => {
    expect(occ("valid? || valid || valid! || valid != x\n", "valid", "ruby").code).toEqual(["1:11", "1:30"]);
  });

  it("Lua: long comments and long strings", () => {
    const r = occ("--[[ foo ]] local s = [==[ foo ]==] .. foo -- foo\n", "foo", "lua");
    expect(r.code).toEqual(["1:40"]);
    expect(r.other).toEqual(["1:6", "1:28", "1:47"]);
  });

  it("C, Java, Dart and Scala strings", () => {
    expect(occ("char c = 'f'; char *s = \"foo\"; foo(c, s);\n", "foo", "c").code).toEqual(["1:32"]);
    expect(occ('String t = """\nfoo\n"""; foo(t);\n', "foo", "java").code).toEqual(["3:6"]);
    expect(occ("var s = r'$foo' + '$foo ${foo}' + '''foo''';\n", "foo", "dart").code).toEqual(["1:21", "1:27"]);
    expect(occ('val s = """foo""" /* a /* foo */ */ + foo\n', "foo", "scala").code).toEqual(["1:39"]);
  });

  it("validates new names", () => {
    expect(invalidIdentifierReason("fooBar", "js")).toBeNull();
    expect(invalidIdentifierReason("$el", "js")).toBeNull();
    expect(invalidIdentifierReason("$el", "python")).toMatch(/not a valid identifier/);
    expect(invalidIdentifierReason("class", "js")).toMatch(/reserved/);
    expect(invalidIdentifierReason("2x", "go")).toMatch(/not a valid identifier/);
    expect(invalidIdentifierReason("empty?", "ruby")).toBeNull();
    expect(invalidIdentifierReason("a-b", "rust")).toMatch(/not a valid identifier/);
  });
});
