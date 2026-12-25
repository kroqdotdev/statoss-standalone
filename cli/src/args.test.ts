import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { helpFor, parse } from "./args.ts";
import { VERSION } from "./version.ts";

describe("parse", () => {
  it("reads a command, its words and its options", () => {
    expect(
      parse(["schema", "--apply", "-y", "--prune", "--app", "web"]),
    ).toEqual({
      command: "schema",
      positionals: [],
      values: { apply: true, yes: true, prune: true, app: "web" },
    });
    expect(
      parse([
        "sourcemaps",
        "upload",
        "./dist",
        "--release=v1.2.0",
        "--dist",
        "web",
        "--dry-run",
      ]),
    ).toEqual({
      command: "sourcemaps upload",
      positionals: ["./dist"],
      values: { release: "v1.2.0", dist: "web", "dry-run": true },
    });
    expect(
      parse([
        "releases",
        "deploy",
        "v1.2.0",
        "-e",
        "production",
        "--name",
        "7",
      ]),
    ).toEqual({
      command: "releases deploy",
      positionals: ["v1.2.0"],
      values: { env: "production", name: "7" },
    });
    // A search's words are one query, however many; -- lets one start with -.
    expect(
      parse(["logs", "search", "level:error", '"timed out"', "-n", "20"]),
    ).toEqual({
      command: "logs search",
      positionals: ['level:error "timed out"'],
      values: { limit: "20" },
    });
    expect(parse(["logs", "search", "--json", "--", "-level:debug"])).toEqual({
      command: "logs search",
      positionals: ["-level:debug"],
      values: { json: true },
    });
    expect(parse(["logs", "tail"])).toEqual({
      command: "logs tail",
      positionals: [],
      values: {},
    });
    expect(parse(["logs", "tail", "service:api", "-e", "prod"])).toEqual({
      command: "logs tail",
      positionals: ["service:api"],
      values: { env: "prod" },
    });
    expect(parse(["logs"])).toEqual({
      command: "logs",
      positionals: [],
      values: {},
    });
    // Options may come first.
    expect(parse(["--config", "x.mjs", "schema"])).toMatchObject({
      command: "schema",
      values: { config: "x.mjs" },
    });
  });

  it("answers --version and help wherever they stand", () => {
    expect(parse(["schema", "--version"]).values.version).toBe(true);
    expect(parse(["-v"]).command).toBeNull();
    expect(parse(["help", "releases"])).toMatchObject({
      command: "releases",
      values: { help: true },
    });
    // Help needs none of the command's words.
    expect(parse(["sourcemaps", "upload", "--help"])).toMatchObject({
      command: "sourcemaps upload",
      values: { help: true },
    });
    expect(parse([])).toEqual({ command: null, positionals: [], values: {} });
  });

  it("refuses what it does not know, plainly", () => {
    expect(() => parse(["schema", "--force"])).toThrow(
      "Unknown option --force.",
    );
    expect(() => parse(["schema", "--url"])).toThrow("--url needs a value.");
    expect(() => parse(["schema", "--env", "x"])).toThrow(
      "statoss schema has no --env.",
    );
    expect(() => parse(["deploy"])).toThrow(
      "Unknown command deploy. Run statoss --help.",
    );
    expect(() => parse(["releases", "delete", "v1"])).toThrow(
      "Unknown command releases delete. Run statoss releases --help.",
    );
    expect(() => parse(["sourcemaps", "upload"])).toThrow(
      "statoss sourcemaps upload needs <dir>.",
    );
    expect(() => parse(["releases", "new", "v1", "v2"])).toThrow(
      "statoss releases new takes <version>, not v2.",
    );
    expect(() => parse(["schema", "web"])).toThrow(
      "statoss schema takes no words, not web.",
    );
  });
});

describe("help", () => {
  it("names every command", () => {
    const main = helpFor(null);
    for (const c of [
      "schema",
      "sourcemaps upload",
      "releases new",
      "releases finalize",
      "releases deploy",
      "logs tail",
      "logs search",
    ])
      expect(main).toContain(c);
  });

  it("keeps the version equal to package.json", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(VERSION).toBe(pkg.version);
    expect(helpFor(null)).toContain(`statoss ${pkg.version}`);
  });
});
