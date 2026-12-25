import { readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  carriedDebugId,
  debugIdFromBytes,
  debugIdOf,
  injectCode,
  injectionPoint,
  injectMap,
  snippet,
  sourceMappingUrl,
} from "./inject.ts";
import { decodeMappings, encodeMappings, insertTwoLines } from "./mappings.ts";

/**
 * The fixtures are esbuild 0.25 bundles (`--bundle --minify --sourcemap`)
 * as `<name>.txt` and `<name>.map`, and what sentry-cli 2.58.4's
 * `sourcemaps inject` made of them as `<name>.injected.txt` and
 * `.injected.map`:
 *
 * - orders.min.js: an IIFE, nothing before it (intake's orders-v1);
 * - strict.min.js: "use strict" on the code's own line;
 * - bin.min.cjs: a hashbang, then "use strict" and the code;
 * - banner.min.mjs: a license comment on a line of its own.
 *
 * app.min.js is a bundle sentry-cli injected already (intake's app).
 */
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const text = (name: string) => fixture(name).toString("utf8");

const BUNDLES = [
  "orders.min.js",
  "strict.min.js",
  "bin.min.cjs",
  "banner.min.mjs",
];

type Json = Record<string, unknown>;

/** Every mapped place of a map, by where it was before two lines went in at (line, column). */
function agreesAfterMove(
  before: Json,
  after: Json,
  line: number,
  column: number,
): number {
  const was = new SourceMap(before as never);
  const now = new SourceMap(after as never);
  let checked = 0;
  decodeMappings(before.mappings as string).forEach((segments, l) => {
    for (const seg of segments) {
      const c = seg[0];
      const [nl, nc] =
        l < line || (l === line && c < column)
          ? [l, c]
          : l === line
            ? [l + 2, c - column]
            : [l + 2, c];
      const a = was.findEntry(l, c) as Json;
      const b = now.findEntry(nl, nc) as Json;
      expect(
        [b.originalSource, b.originalLine, b.originalColumn, b.name],
        `${l}:${c}`,
      ).toEqual([a.originalSource, a.originalLine, a.originalColumn, a.name]);
      checked++;
    }
  });
  return checked;
}

describe("injecting as sentry-cli does", () => {
  it("writes each bundle byte for byte as sentry-cli 2.58.4, with its debug ID and mappings", () => {
    for (const name of BUNDLES) {
      const code = text(`${name}.txt`);
      const mapBytes = fixture(`${name}.map`);
      const want = JSON.parse(text(`${name}.injected.map`)) as Json;
      // sentry-cli derives the ID from the map's bytes.
      const id = debugIdFromBytes(mapBytes);
      expect(id, name).toBe(want.debug_id);
      const done = injectCode(code, id);
      expect(done.code, name).toBe(text(`${name}.injected.txt`));
      const map = injectMap(
        JSON.parse(mapBytes.toString()),
        done.line,
        done.column,
        id,
      );
      expect(map.mappings, name).toBe(want.mappings);
      expect(map.debug_id, name).toBe(want.debug_id);
      // Everything else in the map stays as the bundler wrote it.
      const original = JSON.parse(mapBytes.toString()) as Json;
      expect({
        ...map,
        mappings: original.mappings,
        debug_id: undefined,
      }).toEqual({
        ...original,
        debug_id: undefined,
      });
    }
  });

  it("puts the snippet after a hashbang, comments and directives", () => {
    const at = (code: string) => {
      const done = injectCode(code, "x");
      return [done.line, done.column];
    };
    expect(at("(()=>{})();")).toEqual([0, 0]);
    expect(at('"use strict";(()=>{})();')).toEqual([0, 13]);
    expect(at('#!/usr/bin/env node\n"use strict";f()')).toEqual([1, 13]);
    expect(at("/*! MIT */\nf()")).toEqual([1, 0]);
    // As sentry-cli: a comment after a directive is code's.
    expect(at("// a\n'use client';\n/* b */ var a=1;")).toEqual([2, 0]);
    expect(at('"use strict"\n"use client";\nf()')).toEqual([2, 0]);
    // A string that is not a directive is left where it is.
    expect(at('"use strict".split("")')).toEqual([0, 0]);
    expect(at('"abc";f()')).toEqual([0, 0]);
    expect(injectionPoint("/* never closed")).toBe(0);
  });

  it("moves every mapped place with the code", () => {
    for (const name of BUNDLES) {
      const map = JSON.parse(text(`${name}.map`)) as Json;
      const done = injectCode(text(`${name}.txt`), "x");
      const after = injectMap(map, done.line, done.column, "x");
      expect(
        agreesAfterMove(map, after, done.line, done.column),
        name,
      ).toBeGreaterThan(5);
    }
  });

  it("splits a line's segments at the place, before and after", () => {
    // Line 0: columns 0, 5, 13, 20; line 1: column 2.
    const map = {
      version: 3,
      sources: ["a.ts", "b.ts"],
      names: ["n"],
      mappings: encodeMappings([
        [
          [0, 0, 0, 0],
          [5, 0, 0, 4, 0],
          [13, 1, 3, 1],
          [20, 1, 3, 9],
        ],
        [[2, 0, 7, 0]],
      ]),
    };
    const after = injectMap(map, 0, 13, "x");
    expect(decodeMappings(after.mappings as string)).toEqual([
      [
        [0, 0, 0, 0],
        [5, 0, 0, 4, 0],
      ],
      [],
      [
        [0, 1, 3, 1],
        [7, 1, 3, 9],
      ],
      [[2, 0, 7, 0]],
    ]);
    expect(agreesAfterMove(map, after, 0, 13)).toBe(5);
    // A place past every segment of its line moves nothing on it.
    expect(insertTwoLines("AAAA,KAAK", 0, 50)).toBe("AAAA,KAAK;;");
    // A place past the last mapped line changes nothing.
    expect(insertTwoLines("AAAA", 3, 0)).toBe("AAAA");
  });

  it("moves an index map's sections, or flattens it when one starts before the place", () => {
    const inner = {
      version: 3,
      sources: ["i.ts"],
      names: [],
      mappings: "AAAA,EAAE",
    };
    const later = {
      version: 3,
      sections: [
        { offset: { line: 1, column: 0 }, map: inner },
        { offset: { line: 3, column: 4 }, map: inner },
      ],
    };
    const moved = injectMap(later, 1, 0, "x");
    expect(moved.sections).toEqual([
      { offset: { line: 3, column: 0 }, map: inner },
      { offset: { line: 5, column: 4 }, map: inner },
    ]);
    expect(moved.debug_id).toBe("x");
    const early = {
      version: 3,
      sections: [
        { offset: { line: 0, column: 0 }, map: inner },
        {
          offset: { line: 0, column: 20 },
          map: { ...inner, sources: ["j.ts"] },
        },
      ],
    };
    const flat = injectMap(early, 0, 13, "x");
    expect(flat.sections).toBeUndefined();
    expect(flat.sources).toEqual(["i.ts", "j.ts"]);
    // i.ts at 0 and 2 stay; j.ts at 20 and 22 move to the line below the snippet.
    expect(decodeMappings(flat.mappings as string)).toEqual([
      [
        [0, 0, 0, 0],
        [2, 0, 0, 2],
      ],
      [],
      [
        [7, 1, 0, 0],
        [9, 1, 0, 2],
      ],
    ]);
  });

  it("files the debug ID where the SDKs read it, under the bundle's own stack", () => {
    const id = debugIdFromBytes(fixture("orders.min.js.map"));
    const done = injectCode(text("orders.min.js.txt"), id);
    const context: Json = {};
    runInNewContext(done.code, context, {
      filename: "/srv/app/dist/orders.min.js",
    });
    const ids = context._sentryDebugIds as Record<string, string>;
    const [stack] = Object.keys(ids);
    expect(ids[stack]).toBe(id);
    expect(stack).toContain("/srv/app/dist/orders.min.js");
    expect(snippet(id)).toContain(`e._sentryDebugIds[n]="${id}"`);
  });
});

describe("debug IDs", () => {
  it("reads the ID a file carries, and the last sourceMappingURL", () => {
    const app = text("app.min.js.txt");
    expect(carriedDebugId(app)).toBe("bbb8bab9-824b-5f4e-af82-f7e6f537216e");
    expect(carriedDebugId(text("orders.min.js.txt"))).toBeNull();
    expect(sourceMappingUrl(app)).toMatchObject({ url: "app.min.js.map" });
    const two =
      "//# sourceMappingURL=a.map\nf()\n//@ sourceMappingURL=b.map  \n";
    const ref = sourceMappingUrl(two)!;
    expect(ref.url).toBe("b.map");
    expect(two.slice(ref.start, ref.end)).toBe("b.map");
    expect(sourceMappingUrl("f()")).toBeNull();
  });

  it("derives an ID as sentry-cli does, and writes IDs one way", () => {
    // sentry-cli gave intake's orders-v1 map this ID.
    expect(debugIdFromBytes(fixture("orders.min.js.map"))).toBe(
      "781e5403-5338-5969-83d1-1b6c9129dfb8",
    );
    expect(debugIdOf("BBB8BAB9824B5F4EAF82F7E6F537216E")).toBe(
      "bbb8bab9-824b-5f4e-af82-f7e6f537216e",
    );
    expect(debugIdOf("not-an-id")).toBeNull();
    expect(debugIdOf(7)).toBeNull();
  });
});
