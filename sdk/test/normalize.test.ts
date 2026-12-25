import { afterEach, describe, expect, it } from "vitest";
import { captureException, captureMessage, flush } from "../src/index.js";
import { normalize } from "../src/utils.js";
import { NO_INTEGRATIONS, reset, start } from "./helpers.js";

afterEach(reset);

const MB = 1024 * 1024;

describe("normalize", () => {
  it("summarises binary data, Maps and Sets without reading them", () => {
    const shared =
      typeof SharedArrayBuffer === "function"
        ? new SharedArrayBuffer(8)
        : new ArrayBuffer(8);
    expect(
      normalize({
        buffer: Buffer.alloc(30),
        bytes: new Uint8Array(3),
        floats: new Float64Array(4),
        view: new DataView(new ArrayBuffer(16)),
        raw: new ArrayBuffer(1024),
        shared,
        map: new Map([["a", 1]]),
        set: new Set([1, 2, 3]),
      }),
    ).toEqual({
      buffer: "[Buffer(30)]",
      bytes: "[Uint8Array(3)]",
      floats: "[Float64Array(4)]",
      view: "[DataView(16)]",
      raw: "[ArrayBuffer(1024)]",
      shared: `[${shared.constructor.name}(8)]`,
      map: "[Map(1)]",
      set: "[Set(3)]",
    });
  });

  it("reads at most `breadth` entries of arrays and objects", () => {
    const wide: Record<string, number> = {};
    for (let i = 0; i < 5000; i++) wide[`k${i}`] = i;
    const out = normalize({ list: new Array(1_000_000).fill(7), wide }, 5) as {
      list: unknown[];
      wide: Record<string, unknown>;
    };
    expect(out.list).toHaveLength(1001);
    expect(out.list[1000]).toBe("[MaxProperties ~]");
    expect(Object.keys(out.wide)).toHaveLength(1001);
    expect(out.wide.k1000).toBe("[MaxProperties ~]");
  });
});

describe("large values in the host app", () => {
  function measure(run: () => void): { ms: number; heapMb: number } {
    const heap = process.memoryUsage().heapUsed;
    const started = performance.now();
    run();
    return {
      ms: performance.now() - started,
      heapMb: (process.memoryUsage().heapUsed - heap) / MB,
    };
  }

  it("logs a 30 MB Buffer, a 30 MB string and a million-entry Map quickly and cheaply", async () => {
    const original = console.log;
    console.log = () => undefined;
    const h = start({ integrations: { ...NO_INTEGRATIONS, console: true } });
    const buffer = Buffer.alloc(30 * MB);
    const text = "x".repeat(30 * MB);
    const map = new Map<number, number>();
    for (let i = 0; i < 1_000_000; i++) map.set(i, i);

    const cost = measure(() => {
      console.log("payload", buffer);
      console.log(text);
      console.log(map, new Float32Array(buffer.buffer, 0, 4));
    });
    // Copying the buffer into an array took 3 s and about 1 GB of heap.
    expect(cost.ms).toBeLessThan(500);
    expect(cost.heapMb).toBeLessThan(50);

    captureMessage("look");
    await flush();
    const crumbs = h.events()[0].breadcrumbs!.values.map((c) => c.message);
    expect(crumbs[0]).toBe(`payload [Buffer(${30 * MB})]`);
    expect(crumbs[1]).toHaveLength(1027);
    expect(crumbs[2]).toBe("[Map(1000000)] [Float32Array(4)]");
    await reset();
    console.log = original;
  });

  it("captures a Buffer thrown as an exception by its size", async () => {
    const h = start();
    const cost = measure(() => {
      captureException(Buffer.alloc(30 * MB));
    });
    expect(cost.ms).toBeLessThan(500);
    await flush();
    const [event] = h.events();
    expect(event.exception!.values[0].value).toBe(
      `Object captured as exception [Buffer(${30 * MB})]`,
    );
    expect(event.extra).toEqual({ __serialized__: `[Buffer(${30 * MB})]` });
  });
});
