// Compile-time checks: the fixture is type-checked with the SDK's own
// tsconfig, once as written and once without its @ts-expect-error lines.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const fixture = fileURLToPath(
  new URL("./fixtures/schema-types.ts", import.meta.url),
);
const tsconfig = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
const DIRECTIVE = /^\s*\/\/ @ts-expect-error\b.*$/;

function compilerOptions(): ts.CompilerOptions {
  const read = ts.readConfigFile(tsconfig, (path) => ts.sys.readFile(path));
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    dirname(tsconfig),
  );
  // The fixture lies outside rootDir; nothing is written.
  const options = { ...parsed.options, noEmit: true, declaration: false };
  delete options.rootDir;
  delete options.outDir;
  return options;
}

interface Found {
  file: string;
  line: number;
  message: string;
}

/** Type-checks the fixture, with its text replaced when given. */
function check(text?: string): Found[] {
  const options = compilerOptions();
  const host = ts.createCompilerHost(options);
  if (text !== undefined) {
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (name, version, ...rest) =>
      resolve(name) === fixture
        ? ts.createSourceFile(name, text, version)
        : read(name, version, ...rest);
  }
  const program = ts.createProgram([fixture], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => ({
    file: d.file ? resolve(d.file.fileName) : "",
    line:
      d.file && d.start !== undefined
        ? d.file.getLineAndCharacterOfPosition(d.start).line + 1
        : 0,
    message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
  }));
}

describe("schema types", () => {
  it("compiles the right lines and fails each expected one", () => {
    // An unused @ts-expect-error is an error too, so none means both.
    expect(check()).toEqual([]);
  }, 60_000);

  it("fails exactly on the lines after @ts-expect-error", () => {
    const lines = readFileSync(fixture, "utf8").split("\n");
    const expected = lines.flatMap((line, i) =>
      DIRECTIVE.test(line) ? [i + 2] : [],
    );
    expect(expected.length).toBeGreaterThanOrEqual(20);
    const stripped = lines
      .map((line) => (DIRECTIVE.test(line) ? "" : line))
      .join("\n");
    const found = check(stripped);
    expect(found.filter((f) => f.file !== fixture)).toEqual([]);
    expect(
      [...new Set(found.map((f) => f.line))].sort((a, b) => a - b),
    ).toEqual(expected);
  }, 60_000);
});
