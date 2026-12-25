import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundleMaps } from "@/lib/source-maps";
import { readZip } from "@/lib/zip";
import {
  carriedDebugId,
  debugIdFromBytes,
  sourceMappingUrl,
} from "./inject.ts";
import { bundles, mapsNothing, scan, unreadableMap } from "./sourcemaps.ts";

let dir = "";
const fixture = (name: string) =>
  new URL(`./fixtures/${name}`, import.meta.url);

function put(name: string, from: string): void {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  copyFileSync(fixture(from), join(dir, name));
}

function write(name: string, text: string): void {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), text);
}

const INLINE = Buffer.from(
  '{"version":3,"sources":["e.ts"],"names":[],"mappings":"AAAA"}',
);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "statoss-maps-"));
  put("orders.min.js", "orders.min.js.txt");
  put("orders.min.js.map", "orders.min.js.map");
  put("chunks/strict.min.js", "strict.min.js.txt");
  put("chunks/strict.min.js.map", "strict.min.js.map");
  put("app.min.js", "app.min.js.txt");
  put("app.min.js.map", "app.min.js.map");
  write(
    "inline.js",
    `var e=5;\n//# sourceMappingURL=data:application/json;base64,${INLINE.toString("base64")}\n`,
  );
  write("plain.js", "var f=6;\n");
  write("missing.js", "var g=7;\n//# sourceMappingURL=gone.js.map\n");
  write("bad.js", "var h=8;\n");
  write("bad.js.map", "{ not json");
  write("twin.js", "var i=9;\n//# sourceMappingURL=orders.min.js.map\n");
  write("node_modules/dep/index.js", "var j=10;\n");
  write("node_modules/dep/index.js.map", INLINE.toString());
  write("styles.css", "a{}");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("finding minified files and their maps", () => {
  it("pairs each script with its map and works out what injecting writes", () => {
    const found = scan(dir);
    expect(found.pairs.map((p) => [p.file, p.map, p.injected])).toEqual([
      ["app.min.js", "app.min.js.map", false],
      ["chunks/strict.min.js", "chunks/strict.min.js.map", true],
      ["inline.js", "inline.js.map", true],
      ["orders.min.js", "orders.min.js.map", true],
    ]);
    expect(found.noMap).toEqual(["plain.js"]);
    expect(found.problems).toEqual([
      "bad.js: its map bad.js.map is not JSON.",
      "missing.js: its map gone.js.map is not there.",
      "twin.js: its map is orders.min.js's map too; left to orders.min.js.",
    ]);
    const [app, strict, inline, orders] = found.pairs;
    // A file that carries an ID keeps it, and nothing of it is written.
    expect(app.debugId).toBe("bbb8bab9-824b-5f4e-af82-f7e6f537216e");
    expect(app.writes).toEqual([]);
    // The map first, then the file.
    expect(orders.writes.map((w) => w.path)).toEqual([
      join(dir, "orders.min.js.map"),
      join(dir, "orders.min.js"),
    ]);
    expect(orders.debugId).toBe("781e5403-5338-5969-83d1-1b6c9129dfb8");
    expect(carriedDebugId(orders.writes[1].data)).toBe(orders.debugId);
    expect(JSON.parse(orders.mapBytes.toString()).debug_id).toBe(
      orders.debugId,
    );
    expect(strict.writes).toHaveLength(2);
    // An inline map is rewritten in place, its ID from its own bytes.
    expect(inline.debugId).toBe(debugIdFromBytes(INLINE));
    expect(inline.writes.map((w) => w.path)).toEqual([join(dir, "inline.js")]);
    const url = sourceMappingUrl(inline.writes[0].data)!.url;
    expect(url.startsWith("data:application/json;base64,")).toBe(true);
    const map = JSON.parse(
      Buffer.from(url.slice(url.indexOf(",") + 1), "base64").toString(),
    );
    expect(map).toEqual({
      version: 3,
      sources: ["e.ts"],
      names: [],
      mappings: ";;AAAA",
      debug_id: inline.debugId,
    });
    expect(inline.mapBytes.toString()).toBe(JSON.stringify(map));
  });

  it("counts files whose shared map maps nothing as without a map, as Turbopack's loader chunks", () => {
    const EMPTY = '{"version":3,"sources":[],"names":[],"mappings":""}';
    write("chunks/empty.js.map", EMPTY);
    for (const name of ["loader-a.js", "loader-b.js", "reexport.js"])
      write(
        `chunks/${name}`,
        `(globalThis.TURBOPACK||[]).push([0,1,s=>{s.v(1)}]);\n\n//# sourceMappingURL=empty.js.map\n`,
      );
    write("chunks/sections.js", "var k=11;\n");
    write("chunks/sections.js.map", '{"version":3,"sections":[]}');
    write("chunks/indexed.js", "var m=13;\n");
    write(
      "chunks/indexed.js.map",
      JSON.stringify({
        version: 3,
        sections: [
          { offset: { line: 0, column: 0 }, map: JSON.parse(EMPTY) },
          { offset: { line: 4, column: 0 }, map: JSON.parse(EMPTY) },
        ],
      }),
    );
    write("chunks/lines.js", "var l=12;\n");
    write(
      "chunks/lines.js.map",
      '{"version":3,"sources":["l.ts"],"names":[],"mappings":";;,;"}',
    );
    const found = scan(dir, true);
    expect(found.noMap).toEqual([
      "chunks/indexed.js",
      "chunks/lines.js",
      "chunks/loader-a.js",
      "chunks/loader-b.js",
      "chunks/reexport.js",
      "chunks/sections.js",
      "plain.js",
    ]);
    expect(found.problems).not.toContainEqual(
      expect.stringMatching(/^chunks\//),
    );
    expect(found.pairs.map((p) => p.file)).not.toContain("chunks/loader-a.js");
    // Left as they were: no debug ID goes into a file with nothing to map.
    expect(readFileSync(join(dir, "chunks/loader-a.js"), "utf8")).not.toMatch(
      /debugId=/,
    );
    expect(readFileSync(join(dir, "chunks/empty.js.map"), "utf8")).toBe(EMPTY);
  });

  it("keeps a map with any mapping, an index map's included", () => {
    const empty = { version: 3, sources: [], names: [], mappings: ";;" };
    const real = { version: 3, sources: ["a.ts"], names: [], mappings: "AAAA" };
    expect(mapsNothing(empty)).toBe(true);
    expect(mapsNothing(real)).toBe(false);
    const at = (line: number) => ({ line, column: 0 });
    expect(
      mapsNothing({
        version: 3,
        sections: [
          { offset: at(0), map: empty },
          { offset: at(2), map: real },
        ],
      }),
    ).toBe(false);
    // A section this cannot read is left to the flattener, which says why.
    expect(
      mapsNothing({ version: 3, sections: [{ offset: at(0), url: "x.map" }] }),
    ).toBe(false);
  });

  it("uses the ID a map carries", () => {
    write("own.js", "var k=1;\n//# sourceMappingURL=own.js.map\n");
    write(
      "own.js.map",
      '{"version":3,"sources":["k.ts"],"names":[],"mappings":"AAAA","debugId":"AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE"}',
    );
    const own = scan(dir).pairs.find((p) => p.file === "own.js")!;
    expect(own.debugId).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  });

  it("knows the maps the errors box would not read", () => {
    expect(
      unreadableMap({ mappings: "AAAA", sources: [], names: [] }),
    ).toBeNull();
    expect(unreadableMap({ sections: [] })).toBeNull();
    expect(
      unreadableMap({
        mappings: ";".repeat(1_000_000),
        sources: [],
        names: [],
      }),
    ).toMatch(/million lines/);
    expect(
      unreadableMap({
        mappings: "A".repeat(17 * 1024 * 1024),
        sources: [],
        names: [],
      }),
    ).toMatch(/16 MiB/);
  });
});

describe("bundles", () => {
  it("holds maps the server reads by debug ID", () => {
    const { pairs } = scan(dir);
    const made = bundles(
      pairs,
      { project: "web", release: "v1" },
      64 * 1024 * 1024,
    );
    expect(made.tooLarge).toEqual([]);
    expect(made.bundles).toHaveLength(1);
    expect(made.bundles[0].maps).toBe(4);
    const entries = readZip(made.bundles[0].zip);
    const manifest = JSON.parse(
      entries.get("manifest.json")!.read().toString(),
    );
    expect(manifest).toMatchObject({
      org: "statoss",
      project: "web",
      release: "v1",
    });
    const maps = bundleMaps(entries);
    expect(maps.map((m) => [m.url, m.debugId])).toEqual(
      pairs.map((p) => [`~/${p.map}`, p.debugId]),
    );
    for (const m of maps) expect(m.load()?.mappings).toBeTruthy();
    // The same maps make the same bundle.
    expect(
      bundles(
        pairs,
        { project: "web", release: "v1" },
        64 * 1024 * 1024,
      ).bundles[0].zip.equals(made.bundles[0].zip),
    ).toBe(true);
  });

  it("splits maps across bundles to stay under the server's size", () => {
    const { pairs } = scan(dir);
    const made = bundles(pairs, { project: "web" }, 2_000);
    expect(made.bundles.length).toBeGreaterThan(1);
    expect(made.bundles.every((b) => b.zip.length <= 2_000)).toBe(true);
    expect(
      made.bundles.reduce((n, b) => n + b.maps, 0) + made.tooLarge.length,
    ).toBe(4);
    const tiny = bundles(pairs, { project: "web" }, 700);
    expect(tiny.tooLarge.length).toBeGreaterThan(0);
  });
});

describe("links and places outside the directory", () => {
  it("follows links that stay inside, once each, and leaves the rest alone", () => {
    const outside = mkdtempSync(join(tmpdir(), "statoss-outside-"));
    try {
      copyFileSync(fixture("orders.min.js.txt"), join(outside, "far.min.js"));
      copyFileSync(
        fixture("orders.min.js.map"),
        join(outside, "far.min.js.map"),
      );
      symlinkSync(join(dir, "chunks"), join(dir, "again"));
      symlinkSync(join(dir, "app.min.js"), join(dir, "alias.js"));
      symlinkSync(join(outside, "far.min.js"), join(dir, "far.min.js"));
      symlinkSync(outside, join(dir, "elsewhere"));
      write(
        "side.js",
        "var k=11;\n//# sourceMappingURL=../" +
          join(outside, "far.min.js.map").split("/").slice(-2).join("/") +
          "\n",
      );
      const found = scan(dir);
      expect(found.pairs.map((p) => p.file)).toEqual([
        "app.min.js",
        "chunks/strict.min.js",
        "inline.js",
        "orders.min.js",
      ]);
      expect(found.problems).toEqual(
        expect.arrayContaining([
          "elsewhere: a link outside the directory; left alone.",
          "far.min.js: a link outside the directory; left alone.",
          "side.js: its map is outside the directory; left alone. Point the upload at a directory holding both.",
        ]),
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
