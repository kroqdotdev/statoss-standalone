import { readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  MAP_UNPACKED_MAX,
  SourceMapError,
  bundleMaps,
  debugIdOf,
  decodeMappings,
  encodeMappings,
  flatten,
  mapRows,
} from "./source-maps";
import { readZip, ZipError } from "./zip";

const dir = "src/lib/source-map-fixtures";
/** A bundle as sentry-cli 2.58.6 uploaded it, from esbuild's output after `sourcemaps inject`. */
const bundle = readFileSync(`${dir}/bundle.zip`);
const map = JSON.parse(readFileSync(`${dir}/app.min.js.map`, "utf8"));

describe("readZip", () => {
  it("reads sentry-cli's bundle", () => {
    const entries = readZip(bundle);
    expect([...entries.keys()].sort()).toEqual([
      "files/_/_/app.min.js",
      "files/_/_/app.min.js.map",
      "manifest.json",
    ]);
    expect(entries.get("files/_/_/app.min.js")!.read().toString()).toContain(
      "_sentryDebugIds",
    );
  });

  it("refuses what is not a zip, and states each entry's size before unpacking it", () => {
    expect(() => readZip(Buffer.from("not a zip at all, sorry"))).toThrow(
      ZipError,
    );
    expect(readZip(bundle).get("files/_/_/app.min.js.map")!.size).toBe(552);
  });
});

describe("mappings", () => {
  it("decodes and encodes a real map unchanged", () => {
    const lines = decodeMappings(map.mappings);
    expect(lines.length).toBeGreaterThan(0);
    expect(encodeMappings(lines)).toBe(map.mappings);
  });

  it("flattens an index map, moving each section by its offset", () => {
    const one = flatten(map);
    const index = {
      version: 3,
      sections: [
        { offset: { line: 0, column: 0 }, map },
        { offset: { line: 10, column: 4 }, map: { ...map, sourceRoot: "lib" } },
      ],
    };
    const flat = flatten(index);
    expect(flat.sources).toEqual([
      ...one.sources,
      ...one.sources.map((s) => `lib/${s}`),
    ]);
    const lines = decodeMappings(flat.mappings);
    const first = decodeMappings(one.mappings);
    // inject put its snippet first, so the code's mappings start lower.
    const k = first.findIndex((l) => l.length > 0);
    // The section's own first line starts four columns in; its sources
    // come after the first section's.
    expect(lines[10 + k][0][0]).toBe(first[k][0][0] + (k === 0 ? 4 : 0));
    expect(lines[10 + k][0][1]).toBe(first[k][0][1] + one.sources.length);
    expect(flat.sourcesContent).toHaveLength(flat.sources.length);
  });
});

describe("bundleMaps and mapRows", () => {
  it("finds the map with its debug ID, and splits it into an index and its sources", () => {
    const maps = bundleMaps(readZip(bundle));
    expect(maps).toHaveLength(1);
    expect(maps[0]).toMatchObject({
      debugId: "bbb8bab9-824b-5f4e-af82-f7e6f537216e",
      url: "~/app.min.js.map",
    });
    const rows = mapRows(maps[0].url, maps[0].load()!);
    expect(rows[0].kind).toBe("map");
    expect(JSON.parse(rows[0].content)).not.toHaveProperty("sourcesContent");
    expect(rows.slice(1)).toEqual([
      { kind: "source", name: "0", content: map.sourcesContent[0] },
    ]);
  });

  it("gives a map the debug ID of the minified file that points at it", () => {
    const manifest = {
      files: {
        "files/a.js": {
          type: "minified_source",
          url: "~/static/a.js",
          headers: {
            "Debug-Id": "BBB8BAB9824B5F4EAF82F7E6F537216E",
            sourcemap: "a.js.map",
          },
        },
        "files/a.js.map": { type: "source_map", url: "~/static/a.js.map" },
      },
    };
    const entry = (b: Buffer) => ({ size: b.length, read: () => b });
    const entries = new Map([
      ["manifest.json", entry(Buffer.from(JSON.stringify(manifest)))],
      ["files/a.js.map", entry(Buffer.from(JSON.stringify(map)))],
    ]);
    expect(bundleMaps(entries)[0].debugId).toBe(
      "bbb8bab9-824b-5f4e-af82-f7e6f537216e",
    );
  });

  it("refuses a map whose entry unpacks past the limit, before it reads it", () => {
    const manifest = {
      files: {
        "files/a.js.map": {
          type: "source_map",
          url: "~/static/a.js.map",
          headers: { "debug-id": "BBB8BAB9824B5F4EAF82F7E6F537216E" },
        },
      },
    };
    const text = (b: Buffer) => ({ size: b.length, read: () => b });
    let reads = 0;
    const entries = (size: number) =>
      new Map([
        ["manifest.json", text(Buffer.from(JSON.stringify(manifest)))],
        [
          "files/a.js.map",
          {
            size,
            read: () => {
              reads++;
              return Buffer.from(JSON.stringify(map));
            },
          },
        ],
      ]);
    expect(MAP_UNPACKED_MAX).toBe(64 * 1024 * 1024);
    // At the limit it is found, and nothing is unpacked until it is loaded.
    const found = bundleMaps(entries(MAP_UNPACKED_MAX));
    expect(found).toHaveLength(1);
    expect(reads).toBe(0);
    // A byte past it, the bundle is refused, and still nothing was read.
    expect(() => bundleMaps(entries(MAP_UNPACKED_MAX + 1))).toThrow(
      SourceMapError,
    );
    expect(() => bundleMaps(entries(MAP_UNPACKED_MAX + 1))).toThrow(
      /~\/static\/a\.js\.map unpacks to 64\.0 MB; a map may unpack to 64 MB/,
    );
    expect(reads).toBe(0);
  });

  it("reads debug IDs with or without dashes, and refuses others", () => {
    expect(debugIdOf("BBB8BAB9824B5F4EAF82F7E6F537216E")).toBe(
      "bbb8bab9-824b-5f4e-af82-f7e6f537216e",
    );
    expect(debugIdOf("not-an-id")).toBeNull();
    expect(debugIdOf(42)).toBeNull();
  });
});

/** A one-entry zip with a deflated body, built by hand. */
function deflatedZip(packed: Buffer, stated: number): Buffer {
  const name = Buffer.from("a.txt");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(stated, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(stated, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const dirAt = local.length + name.length + packed.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(dirAt, 16);
  return Buffer.concat([local, name, packed, central, name, end]);
}

describe("deflated entries", () => {
  const body = Buffer.from("hello hello hello hello");

  it("unpacks a deflated entry by its stated size only", () => {
    const zip = deflatedZip(deflateRawSync(body), body.length);
    expect(readZip(zip).get("a.txt")!.read().toString()).toBe(body.toString());
  });

  it("refuses an entry that unpacks past its stated size, or to less, as a bad archive", () => {
    for (const stated of [body.length - 5, body.length + 5]) {
      const entry = readZip(deflatedZip(deflateRawSync(body), stated)).get(
        "a.txt",
      )!;
      expect(() => entry.read()).toThrow(ZipError);
      expect(() => entry.read()).toThrow("entry size does not match");
    }
  });

  it("refuses an entry that is not deflate as a bad archive", () => {
    const entry = readZip(deflatedZip(Buffer.from("not deflate"), 20)).get(
      "a.txt",
    )!;
    expect(() => entry.read()).toThrow(ZipError);
  });
});

describe("sizes intake reads", () => {
  it("leaves out a source too large, and stores no map too large", () => {
    const flat = flatten(map);
    const big = "x".repeat(4 * 1024 * 1024 + 1);
    const rows = mapRows("~/a.js.map", { ...flat, sourcesContent: [big] });
    expect(rows.map((r) => r.kind)).toEqual(["map"]);
    const huge = { ...flat, mappings: "A".repeat(16 * 1024 * 1024 + 1) };
    expect(mapRows("~/a.js.map", huge)).toEqual([]);
  });
});

describe("index maps as uploaded", () => {
  it("refuses offsets out of range at once, without building lines for them", () => {
    for (const offset of [
      { line: 2e7, column: 0 },
      { line: 1e400, column: 0 },
      { line: -1, column: 0 },
      { line: 0.5, column: 0 },
      { line: 0, column: 1e12 },
    ]) {
      const started = Date.now();
      expect(() =>
        flatten({ version: 3, sections: [{ offset, map }] }),
      ).toThrow(/out of range|too many lines/);
      expect(Date.now() - started).toBeLessThan(200);
    }
  });

  it("stores no map with more generated lines than intake reads", () => {
    const flat = flatten(map);
    expect(
      mapRows("~/a.js.map", { ...flat, mappings: ";".repeat(1_000_000) }),
    ).toEqual([]);
  });
});
