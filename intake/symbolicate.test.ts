import { describe, expect, it } from "vitest";
import {
  APP_DEBUG_ID,
  MemoryFiles,
  bundleFixture,
  thrownFrames,
} from "./fixtures/helpers.ts";
import { MINIFIED, normalizeEvent } from "./normalize.ts";
import {
  Cache,
  FAILED_MS,
  MISS_MS,
  type Stack,
  Symbolicator,
  resolveSource,
  trimLine,
  wanted,
} from "./symbolicate.ts";

type Json = Record<string, unknown>;

const APP = 7;
const APP_JS = "/srv/app/dist/app.min.js";
const ORDERS_JS = "/srv/app/dist/orders.min.js";
const V1_ID = "11111111-1111-4111-8111-111111111111";
const FAR = Date.now() + 60_000;

function event(frames: Json[], images: [string, string][]): Json {
  return {
    event_id: "207b2d8d67144641861f15687ec52538",
    platform: "node",
    exception: {
      values: [{ type: "TypeError", value: "x", stacktrace: { frames } }],
    },
    debug_meta: {
      images: images.map(([code_file, debug_id]) => ({
        type: "sourcemap",
        code_file,
        debug_id,
      })),
    },
  };
}

/** The app fixture thrown, as an event with its debug id. */
function appEvent(): { raw: Json; frames: Json[] } {
  const frames = thrownFrames(bundleFixture("app").code, APP_JS);
  return { raw: event(frames, [[APP_JS, APP_DEBUG_ID]]), frames };
}

function appFiles(): MemoryFiles {
  return new MemoryFiles().add(APP, APP_DEBUG_ID, bundleFixture("app").map);
}

async function mapRaw(
  s: Symbolicator,
  raw: Json,
  app = APP,
  deadline = FAR,
): Promise<number> {
  const stacks = wanted(raw);
  return stacks ? s.map(app, stacks, deadline) : 0;
}

const SOURCE = bundleFixture("app")
  .map.match(/"sourcesContent":\["(.*?)"\]/)![1]
  .split("\\n")
  .map((l) => l.replace(/\\"/g, '"'));

describe("wanted", () => {
  it("finds the frames whose file has a map, in exceptions, threads and the event's stack", () => {
    const frame = (n: number) => ({ filename: APP_JS, lineno: 3, colno: n });
    const raw: Json = {
      exception: { values: [{ stacktrace: { frames: [frame(1), frame(2)] } }] },
      threads: { values: [{ stacktrace: { frames: [frame(3)] } }] },
      stacktrace: { frames: [{ filename: "/other.js", lineno: 1, colno: 1 }] },
      debug_meta: {
        images: [
          { type: "sourcemap", code_file: APP_JS, debug_id: APP_DEBUG_ID },
        ],
      },
    };
    const stacks = wanted(raw)!;
    expect(stacks.map((s) => s.frames.map((f) => f.colno))).toEqual([
      [1, 2],
      [3],
    ]);
    expect(stacks[0].ids).toEqual([APP_DEBUG_ID, APP_DEBUG_ID]);
  });

  it("reads abs_path, else filename, as the SDKs choose code_file", () => {
    const frames = [
      { abs_path: APP_JS, filename: "app.min.js", lineno: 1, colno: 1 },
      { abs_path: "", filename: APP_JS, lineno: 1, colno: 1 },
      { abs_path: "/elsewhere.js", filename: APP_JS, lineno: 1, colno: 1 },
    ];
    // Upper case and without dashes, it is still the id.
    const id = APP_DEBUG_ID.replace(/-/g, "").toUpperCase();
    expect(wanted(event(frames, [[APP_JS, id]]))![0].ids).toEqual([
      APP_DEBUG_ID,
      APP_DEBUG_ID,
      null,
    ]);
  });

  it("leaves out frames without a place, other images and bad ids", () => {
    const frames = [
      { filename: APP_JS, lineno: 3 },
      { filename: APP_JS, lineno: 0, colno: 4 },
      { filename: APP_JS, lineno: "3", colno: 4 },
    ];
    expect(wanted(event(frames, [[APP_JS, APP_DEBUG_ID]]))).toBeNull();
    const one = [{ filename: APP_JS, lineno: 3, colno: 4 }];
    expect(wanted(event(one, [[APP_JS, "not-a-uuid"]]))).toBeNull();
    const elf = event(one, []);
    (elf.debug_meta as Json).images = [
      { type: "elf", code_file: APP_JS, debug_id: APP_DEBUG_ID },
    ];
    expect(wanted(elf)).toBeNull();
    expect(wanted({ exception: { values: [] } })).toBeNull();
  });
});

describe("Symbolicator", () => {
  it("maps V8's stack of a sentry-cli bundle back to its source", async () => {
    const { raw, frames } = appEvent();
    frames[3].pre_context = ["minified"];
    frames[3].context_line = "(()=>{function n(r){...";
    const s = new Symbolicator(appFiles());
    expect(await mapRaw(s, raw)).toBe(4);
    const common = {
      filename: "../src/app.ts",
      abs_path: "/srv/app/src/app.ts",
      in_app: true,
    };
    const minified = (column: number, fn: string, unnamed = false) => ({
      [MINIFIED]: {
        path: APP_JS,
        line: 3,
        column,
        function: fn,
        ...(unnamed ? { unnamed } : {}),
      },
    });
    expect(frames).toEqual([
      {
        ...common,
        function: "?",
        lineno: 8,
        colno: 10,
        pre_context: SOURCE.slice(2, 7),
        context_line: "checkout();",
        post_context: [],
        ...minified(95, "?", true),
      },
      {
        ...common,
        function: "?",
        lineno: 8,
        colno: 1,
        pre_context: SOURCE.slice(2, 7),
        context_line: "checkout();",
        post_context: [],
        ...minified(89, "?", true),
      },
      {
        ...common,
        function: "checkout",
        lineno: 6,
        colno: 10,
        pre_context: SOURCE.slice(0, 5),
        context_line: '  return loadCart("missing");',
        post_context: SOURCE.slice(6, 8),
        ...minified(76, "t"),
      },
      {
        ...common,
        function: "loadCart",
        lineno: 2,
        colno: 88,
        pre_context: SOURCE.slice(0, 1),
        context_line: SOURCE[1],
        post_context: SOURCE.slice(2, 7),
        ...minified(44, "n"),
      },
    ]);
  });

  it("names a function from where its caller called it", async () => {
    // orderTotal's own place is its call of lineTotal, which the map
    // names; onOrder was called from outside the bundle, so nothing
    // named it, and it keeps V8's minified name.
    const { code, map } = bundleFixture("orders-v1");
    const frames = thrownFrames(code, ORDERS_JS, (c) =>
      (c.onOrder as (o: unknown) => void)({ lines: [{ qty: 1 }] }),
    );
    const s = new Symbolicator(new MemoryFiles().add(APP, V1_ID, map));
    await mapRaw(s, event(frames, [[ORDERS_JS, V1_ID]]));
    expect(frames.map((f) => [f.function, f.filename, f.lineno])).toEqual([
      ["Object.i [as onOrder]", "../src/main.ts", 4],
      ["orderTotal", "../src/orders.ts", 12],
      ["lineTotal", "../src/orders.ts", 7],
    ]);
  });

  it("keeps the minified place, which normalize carries and no SDK can set", async () => {
    const { raw } = appEvent();
    await mapRaw(new Symbolicator(appFiles()), raw);
    const n = normalizeEvent(raw, { received: Date.now(), clientIp: "" })!;
    const stored = n.event.exceptions[0].frames;
    expect(stored[3]).toMatchObject({
      file: "../src/app.ts",
      path: "/srv/app/src/app.ts",
      module: "",
      function: "loadCart",
      line: 2,
      column: 88,
      minified: { path: APP_JS, line: 3, column: 44, function: "n" },
    });
    expect(n.event.grouping.parts).toEqual([
      "TypeError",
      "../src/app.ts",
      "../src/app.ts",
      "../src/app.ts checkout",
      "../src/app.ts loadCart",
    ]);

    const sent = event(
      [
        {
          filename: "/x.js",
          lineno: 1,
          colno: 1,
          minified: { path: "/y.js", line: 9, column: 9, function: "z" },
        },
      ],
      [],
    );
    const plain = normalizeEvent(sent, { received: Date.now(), clientIp: "" })!;
    expect(plain.event.exceptions[0].frames[0].minified).toBeUndefined();
  });

  it("maps without context when the source is not there", async () => {
    const files = appFiles();
    files.sources.clear();
    const { raw, frames } = appEvent();
    frames[3].context_line = "(()=>{function n(r){...";
    expect(await mapRaw(new Symbolicator(files), raw)).toBe(4);
    expect(frames[3]).toEqual({
      filename: "../src/app.ts",
      abs_path: "/srv/app/src/app.ts",
      function: "loadCart",
      lineno: 2,
      colno: 88,
      in_app: true,
      [MINIFIED]: { path: APP_JS, line: 3, column: 44, function: "n" },
    });
  });

  it("marks sources under node_modules not in-app", async () => {
    const map = JSON.stringify({
      version: 3,
      sources: ["../node_modules/cart-lib/index.js", "../src/app.ts"],
      names: [],
      mappings: "AAAA,ECAA",
    });
    const files = new MemoryFiles().add(APP, APP_DEBUG_ID, map);
    const frames: Json[] = [
      { filename: APP_JS, lineno: 1, colno: 1, in_app: true },
      { filename: APP_JS, lineno: 1, colno: 3, in_app: true },
    ];
    await mapRaw(
      new Symbolicator(files),
      event(frames, [[APP_JS, APP_DEBUG_ID]]),
    );
    expect(frames.map((f) => [f.abs_path, f.in_app])).toEqual([
      ["/srv/app/node_modules/cart-lib/index.js", false],
      ["/srv/app/src/app.ts", true],
    ]);
  });

  it("leaves frames it cannot map as they were", async () => {
    const before = [
      { filename: APP_JS, function: "e", lineno: 3, colno: 1, in_app: true },
      { filename: APP_JS, function: "e", lineno: 2, colno: 9, in_app: true },
      { filename: "/srv/app/other.js", lineno: 3, colno: 44, in_app: true },
    ];
    const frames = structuredClone(before);
    const raw = event(frames, [[APP_JS, APP_DEBUG_ID]]);
    expect(await mapRaw(new Symbolicator(appFiles()), raw)).toBe(0);
    expect(frames).toEqual(before);
    // No map at all.
    const { raw: other, frames: theirs } = appEvent();
    const copy = structuredClone(theirs);
    expect(await mapRaw(new Symbolicator(new MemoryFiles()), other)).toBe(0);
    expect(theirs).toEqual(copy);
  });

  it("keeps apps apart", async () => {
    const files = appFiles();
    const { raw } = appEvent();
    expect(await mapRaw(new Symbolicator(files), raw, 8)).toBe(0);
    expect(files.reads).toEqual([`8:${APP_DEBUG_ID}`]);
  });

  it("reads a map and a source once while cached, and once at a time", async () => {
    const files = appFiles();
    let open = () => {};
    files.gate = new Promise((r) => (open = r));
    const s = new Symbolicator(files);
    const first = mapRaw(s, appEvent().raw);
    const second = mapRaw(s, appEvent().raw);
    await new Promise((r) => setTimeout(r, 5));
    expect(files.reads).toEqual([`7:${APP_DEBUG_ID}`]);
    open();
    expect(await Promise.all([first, second])).toEqual([4, 4]);
    expect(await mapRaw(s, appEvent().raw)).toBe(4);
    expect(files.reads).toEqual([`7:${APP_DEBUG_ID}`, `7:${APP_DEBUG_ID}:0`]);
    expect(s.maps.size).toBe(1);
    expect(s.sources.size).toBe(1);
  });

  it("asks again for what was not there only after a while", async () => {
    let now = Date.parse("2026-10-08T12:00:00Z");
    const files = new MemoryFiles();
    const s = new Symbolicator(files, { now: () => now });
    const ask = () => mapRaw(s, appEvent().raw, APP, now + 5_000);
    await ask();
    await ask();
    expect(files.reads.length).toBe(1);
    now += MISS_MS;
    files.add(APP, APP_DEBUG_ID, bundleFixture("app").map);
    expect(await ask()).toBe(4);
    expect(files.reads.length).toBe(3);

    // After ClickHouse failed, for a shorter while.
    const failing = new MemoryFiles();
    failing.fail = true;
    const t = new Symbolicator(failing, { now: () => now });
    const tell = () => mapRaw(t, appEvent().raw, APP, now + 5_000);
    expect(await tell()).toBe(0);
    expect(await tell()).toBe(0);
    expect(failing.reads.length).toBe(1);
    now += FAILED_MS;
    expect(await tell()).toBe(0);
    expect(failing.reads.length).toBe(2);
  });

  it("takes a map that does not parse as missing", async () => {
    const files = new MemoryFiles();
    files.maps.set(`7:${APP_DEBUG_ID}`, '{"version":3,"sections":[]}');
    const s = new Symbolicator(files);
    expect(await mapRaw(s, appEvent().raw)).toBe(0);
    expect(await mapRaw(s, appEvent().raw)).toBe(0);
    expect(files.reads.length).toBe(1);
  });

  it("reads nothing once past its deadline", async () => {
    const files = appFiles();
    const stacks = wanted(appEvent().raw) as Stack[];
    expect(await new Symbolicator(files).map(APP, stacks, Date.now() - 1)).toBe(
      0,
    );
    expect(files.reads).toEqual([]);
  });
});

describe("Cache", () => {
  const value = (bytes: number) => ({ bytes });

  it("drops the least recently used past its bytes", async () => {
    const c = new Cache<{ bytes: number }>(100);
    await c.get("a", async () => value(40));
    await c.get("b", async () => value(40));
    await c.get("a", async () => null);
    await c.get("c", async () => value(40));
    expect(c.bytes).toBe(80);
    let loaded = false;
    await c.get("b", async () => ((loaded = true), value(40)));
    expect(loaded).toBe(true);
    expect(await c.get("c", async () => null)).toEqual(value(40));
  });

  it("does not keep a value bigger than itself, and measures one that grew", async () => {
    const c = new Cache<{ bytes: number }>(100);
    expect(await c.get("big", async () => value(101))).toEqual(value(101));
    expect(c.size).toBe(0);
    const a = value(30);
    await c.get("a", async () => a);
    await c.get("b", async () => value(30));
    // A map grows when it is used, so it is the newest by then.
    expect(await c.get("a", async () => null)).toBe(a);
    a.bytes = 90;
    c.measure("a");
    expect(c.size).toBe(1);
    expect(c.bytes).toBe(90);
    expect(await c.get("a", async () => null)).toBe(a);
  });
});

describe("resolveSource", () => {
  it("finds a source from the minified file's place", () => {
    expect(resolveSource(APP_JS, "../src/app.ts")).toBe("/srv/app/src/app.ts");
    expect(resolveSource("app.min.js", "../src/app.ts")).toBe("../src/app.ts");
    expect(resolveSource("~/static/app.js", "../src/a.ts")).toBe("~/src/a.ts");
    expect(
      resolveSource("https://shop.test/static/app.js", "../src/a.ts"),
    ).toBe("https://shop.test/src/a.ts");
    expect(resolveSource("app:///dist/app.js", "../src/a.ts")).toBe(
      "app:///src/a.ts",
    );
    expect(resolveSource("https://shop.test/static/app.js", "/src/a.ts")).toBe(
      "https://shop.test/src/a.ts",
    );
    expect(resolveSource(APP_JS, "webpack://shop/./src/a.ts")).toBe(
      "webpack://shop/./src/a.ts",
    );
    expect(resolveSource(APP_JS, "/abs/a.ts")).toBe("/abs/a.ts");
  });
});

describe("trimLine", () => {
  it("keeps 140 characters around the column of a line over 150", () => {
    expect(trimLine("x".repeat(150), 1)).toBe("x".repeat(150));
    const line = Array.from({ length: 400 }, (_, i) => String(i % 10)).join("");
    expect(trimLine(line, 1)).toBe(`${line.slice(0, 140)}...`);
    expect(trimLine(line, 200)).toBe(`...${line.slice(140, 280)}...`);
    expect(trimLine(line, 400)).toBe(`...${line.slice(260)}`);
  });
});

describe("names a map leaves as written", () => {
  it("keeps them in grouping when the map renames nothing, so two functions stay two issues", async () => {
    // As tsc or esbuild without minify write it: no names at all.
    const id = "44444444-4444-4444-8444-444444444444";
    const files = new MemoryFiles().add(
      APP,
      id,
      JSON.stringify({
        version: 3,
        sources: ["../src/cart.ts"],
        names: [],
        mappings: "AAAA;AACA",
      }),
    );
    const groupOf = async (fn: string) => {
      const raw = event(
        [
          {
            filename: "/srv/app/dist/cart.js",
            abs_path: "/srv/app/dist/cart.js",
            function: fn,
            lineno: 2,
            colno: 1,
            in_app: true,
          },
        ],
        [["/srv/app/dist/cart.js", id]],
      );
      expect(await mapRaw(new Symbolicator(files), raw)).toBe(1);
      const n = normalizeEvent(raw, { received: Date.now(), clientIp: "" })!;
      expect(n.event.exceptions[0].frames[0].minified?.unnamed).toBeUndefined();
      return n.event.grouping.parts;
    };
    const load = await groupOf("loadCart");
    const save = await groupOf("saveCart");
    expect(load).toContain("../src/cart.ts loadCart");
    expect(save).toContain("../src/cart.ts saveCart");
  });
});
