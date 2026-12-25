import { SourceMap as NodeSourceMap } from "node:module";
import { describe, expect, it } from "vitest";
import { bundleFixture, thrownFrames } from "./fixtures/helpers.ts";
import { LINES_MAX, SourceMap, SourceMapError } from "./sourcemap.ts";

/** Base64 VLQ, for maps made up here. */
function vlq(n: number): string {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = "";
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v) digit |= 32;
    out += chars[digit];
  } while (v);
  return out;
}

function mapOf(over: Record<string, unknown>): string {
  return JSON.stringify({
    version: 3,
    sources: ["a.ts"],
    names: [],
    mappings: "",
    ...over,
  });
}

/**
 * Every place of each generated line against Node's own SourceMap
 * (node:module), which reads the same segment for a place as we do but
 * also answers from an earlier line and carries a name onto segments
 * that have none; the spec says neither.
 */
function agreeWithNode(json: string, lineLengths: number[]): number {
  const ours = SourceMap.parse(json);
  const node = new NodeSourceMap(JSON.parse(json));
  let compared = 0;
  lineLengths.forEach((length, line) => {
    for (let col = 0; col <= length + 2; col++) {
      const got = ours.lookup(line + 1, col + 1);
      const want = node.findEntry(line, col) as {
        generatedLine?: number;
        originalSource?: string;
        originalLine?: number;
        originalColumn?: number;
        name?: string;
      };
      if (
        want.generatedLine !== line ||
        want.originalSource === undefined ||
        want.originalLine === undefined ||
        want.originalColumn === undefined
      ) {
        expect(got, `${line}:${col}`).toBeNull();
        continue;
      }
      expect(got, `${line}:${col}`).not.toBeNull();
      expect(ours.sources[got!.source]).toBe(want.originalSource);
      expect(got!.line).toBe(want.originalLine + 1);
      expect(got!.column).toBe(want.originalColumn + 1);
      if (got!.name >= 0) expect(ours.names[got!.name]).toBe(want.name);
      compared++;
    }
  });
  return compared;
}

/**
 * A made-up map: 60 lines, some empty, up to 300 segments each, of one,
 * four and five fields, so the index's steps are crossed.
 */
function madeUpMap(): { json: string; lengths: number[] } {
  let seed = 7;
  const random = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const lengths: number[] = [];
  const lines: string[] = [];
  const prev = { src: 0, line: 0, col: 0, name: 0 };
  for (let l = 0; l < 60; l++) {
    const count = l % 7 === 3 ? 0 : random(300);
    let col = 0;
    const segments: string[] = [];
    for (let s = 0; s < count; s++) {
      const at = col + 1 + random(6);
      let seg = vlq(at - col);
      col = at;
      const kind = random(10);
      if (kind > 0) {
        const src = random(4);
        const line = Math.max(0, prev.line + random(9) - 4);
        const c = random(120);
        seg += vlq(src - prev.src) + vlq(line - prev.line) + vlq(c - prev.col);
        Object.assign(prev, { src, line, col: c });
        if (kind > 5) {
          const name = random(12);
          seg += vlq(name - prev.name);
          prev.name = name;
        }
      }
      segments.push(seg);
    }
    lines.push(segments.join(","));
    lengths.push(col + 10);
  }
  const json = mapOf({
    sources: ["a.ts", "b.ts", "c.ts", "d.ts"],
    names: Array.from({ length: 12 }, (_, i) => `name${i}`),
    mappings: lines.join(";"),
  });
  return { json, lengths };
}

describe("SourceMap", () => {
  it("maps V8's own stack of a sentry-cli bundle where Node maps it", () => {
    const { code, map } = bundleFixture("app");
    const frames = thrownFrames(code, "/srv/app/dist/app.min.js");
    // Oldest first: the script, the IIFE, checkout (t) and loadCart (n).
    expect(frames.map((f) => [f.lineno, f.colno])).toEqual([
      [3, 95],
      [3, 89],
      [3, 76],
      [3, 44],
    ]);
    const m = SourceMap.parse(map);
    expect(m.sources).toEqual(["../src/app.ts"]);
    const at = frames.map((f) =>
      m.lookup(f.lineno as number, f.colno as number),
    );
    // `node --enable-source-maps` prints app.ts:8:10, 8:1, 6:10 and 2:88.
    expect(at).toEqual([
      { source: 0, line: 8, column: 10, name: -1 },
      { source: 0, line: 8, column: 1, name: 2 },
      { source: 0, line: 6, column: 10, name: 0 },
      { source: 0, line: 2, column: 88, name: -1 },
    ]);
    expect(m.names[0]).toBe("loadCart");
    expect(m.names[2]).toBe("checkout");
    // The place is the segment's start: 3:44 is in the segment at 3:39.
    expect(m.lookup(3, 39)).toEqual(at[3]);
    expect(m.lookup(3, 38)).not.toEqual(at[3]);
  });

  it("agrees with Node's SourceMap at every place of the fixtures", () => {
    for (const name of ["app", "orders-v1", "orders-v2"]) {
      const { code, map } = bundleFixture(name);
      const lengths = code.split("\n").map((l) => l.length);
      expect(agreeWithNode(map, lengths), name).toBeGreaterThan(50);
    }
  });

  it("agrees with Node's SourceMap on long lines and many of them", () => {
    const { json, lengths } = madeUpMap();
    expect(agreeWithNode(json, lengths)).toBeGreaterThan(5_000);
  });

  it("answers the same whatever was looked up before, and in what order", () => {
    const { json, lengths } = madeUpMap();
    const probes: Array<[number, number]> = [];
    let seed = 11;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let i = 0; i < 400; i++) {
      const line = random(lengths.length);
      probes.push([line + 1, random(lengths[line]) + 1]);
    }
    // One map asked in a scrambled order, stopping mid-line each time,
    // against a fresh map for every place.
    const shared = SourceMap.parse(json);
    for (const [line, col] of probes)
      expect(shared.lookup(line, col), `${line}:${col}`).toEqual(
        SourceMap.parse(json).lookup(line, col),
      );
  });

  it("refuses a map with more generated lines than it keeps", () => {
    expect(() =>
      SourceMap.parse(
        mapOf({ sources: ["a.ts"], mappings: ";".repeat(LINES_MAX) }),
      ),
    ).toThrow("too many lines");
  });

  it("counts lines and columns from 1, as Sentry's frames do", () => {
    // Line 1: column 1 to a.ts 1:1, column 3 to a.ts 1:3. Line 2 empty.
    const m = SourceMap.parse(mapOf({ mappings: "AAAA,EAAE;" }));
    expect(m.lookup(1, 1)).toEqual({ source: 0, line: 1, column: 1, name: -1 });
    expect(m.lookup(1, 2)).toEqual({ source: 0, line: 1, column: 1, name: -1 });
    expect(m.lookup(1, 3)).toEqual({ source: 0, line: 1, column: 3, name: -1 });
    // The last segment runs to the end of its line.
    expect(m.lookup(1, 500)).toEqual({
      source: 0,
      line: 1,
      column: 3,
      name: -1,
    });
    expect(m.lookup(0, 1)).toBeNull();
    expect(m.lookup(1, 0)).toBeNull();
    expect(m.lookup(2, 1)).toBeNull();
    expect(m.lookup(3, 1)).toBeNull();
    expect(m.lookup(1.5, 1)).toBeNull();
  });

  it("maps nothing before a line's first segment or in a one-field segment", () => {
    // Line 1 starts at column 5; columns 7 on map to nothing.
    const m = SourceMap.parse(mapOf({ mappings: "IAAA,E" }));
    expect(m.lookup(1, 4)).toBeNull();
    expect(m.lookup(1, 5)).toEqual({ source: 0, line: 1, column: 1, name: -1 });
    expect(m.lookup(1, 7)).toBeNull();
    expect(m.lookup(1, 9)).toBeNull();
  });

  it("carries the fields over from line to line, and names only five-field segments", () => {
    // Line 1: name 1. Line 2: four fields, then a name one up from 1.
    const m = SourceMap.parse(
      mapOf({
        sources: ["a.ts", "b.ts"],
        names: ["x", "y", "z"],
        mappings: "AACEC;AAEE,EAAAC",
      }),
    );
    expect(m.lookup(1, 1)).toEqual({ source: 0, line: 2, column: 3, name: 1 });
    expect(m.lookup(2, 1)).toEqual({ source: 0, line: 4, column: 5, name: -1 });
    expect(m.lookup(2, 3)).toEqual({ source: 0, line: 4, column: 5, name: 2 });
  });

  it("puts sourceRoot in front of relative sources", () => {
    const sources = ["./src/a.ts", "/abs/b.ts", "https://cdn.test/c.ts", null];
    expect(
      SourceMap.parse(mapOf({ sourceRoot: "webpack://app/", sources })).sources,
    ).toEqual([
      "webpack://app/./src/a.ts",
      "/abs/b.ts",
      "https://cdn.test/c.ts",
      "",
    ]);
    expect(
      SourceMap.parse(mapOf({ sourceRoot: "src", sources: ["a.ts"] })).sources,
    ).toEqual(["src/a.ts"]);
    expect(
      SourceMap.parse(mapOf({ sourceRoot: "", sources: ["a.ts"] })).sources,
    ).toEqual(["a.ts"]);
  });

  it("refuses what is not a flat version 3 map", () => {
    for (const json of [
      "not json",
      "[]",
      mapOf({ version: 2 }),
      mapOf({ mappings: undefined }),
      mapOf({ sources: "a.ts" }),
      JSON.stringify({ version: 3, sections: [] }),
    ])
      expect(() => SourceMap.parse(json), json).toThrow(SourceMapError);
  });

  it("gives nothing once a line it reads turns out broken", () => {
    const m = SourceMap.parse(mapOf({ mappings: "AAAA;!!!!" }));
    expect(m.lookup(1, 1)).not.toBeNull();
    expect(m.lookup(2, 1)).toBeNull();
    expect(m.lookup(1, 1)).toBeNull();
    for (const mappings of ["AA", "AAA", "g", "AAAA,ggggggggA"])
      expect(SourceMap.parse(mapOf({ mappings })).lookup(1, 1)).toBeNull();
    // A source or line out of range maps to nothing.
    expect(SourceMap.parse(mapOf({ mappings: "ACAA" })).lookup(1, 1)).toBe(
      null,
    );
    expect(SourceMap.parse(mapOf({ mappings: "AADA" })).lookup(1, 1)).toBe(
      null,
    );
  });

  it("decodes lines only as far as asked, into an index smaller than the segments", () => {
    const mappings = Array.from({ length: 5_000 }, () => "AACA").join(";");
    const m = SourceMap.parse(mapOf({ mappings }));
    const start = m.bytes;
    expect(m.lookup(1, 1)?.line).toBe(2);
    expect(m.bytes).toBe(start);
    expect(m.lookup(5_000, 1)?.line).toBe(5_001);
    expect(m.bytes).toBeGreaterThan(start);

    const long = SourceMap.parse(
      mapOf({ mappings: `AAAA${",CAAC".repeat(99_999)}` }),
    );
    expect(long.lookup(1, 100_000)).toEqual({
      source: 0,
      line: 1,
      column: 100_000,
      name: -1,
    });
    // Every segment decoded, five fields of 4 bytes, would be 2 MB; the
    // index beside the 500 KB of text is a small part of that.
    expect(long.bytes - 500_000).toBeLessThan(200_000);
  });
});
