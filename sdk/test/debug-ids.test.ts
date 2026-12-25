import { afterEach, describe, expect, it } from "vitest";
import { debugIdsByFile } from "../src/debug-ids.js";
import { captureEvent, captureException, flush } from "../src/index.js";
import {
  APP_ID,
  type Capture,
  chromium,
  firefox,
  nodeCjs,
  nodeEsm,
  VENDOR_ID,
  webkit,
} from "./fixtures/debug-ids.js";
import { reset, start } from "./helpers.js";

const g = globalThis as { _sentryDebugIds?: unknown };

afterEach(async () => {
  delete g._sentryDebugIds;
  await reset();
});

const HOST = "http://localhost:5173/static/js";
const ENGINES = [
  {
    name: "Chromium",
    capture: chromium,
    vendor: `${HOST}/vendor.min.js`,
    app: `${HOST}/app.min.js?v=3`,
  },
  {
    name: "Firefox",
    capture: firefox,
    vendor: `${HOST}/vendor.min.js`,
    app: `${HOST}/app.min.js?v=3`,
  },
  {
    // Safari leaves the query out of stack URLs.
    name: "Safari",
    capture: webkit,
    vendor: `${HOST}/vendor.min.js`,
    app: `${HOST}/app.min.js`,
  },
  {
    name: "Node, CommonJS",
    capture: nodeCjs,
    vendor: "/tmp/dbgid/dist/vendor.min.js",
    app: "/tmp/dbgid/dist/app.min.js",
  },
  {
    name: "Node, ES modules",
    capture: nodeEsm,
    vendor: "/tmp/dbgid/esm/vendor.min.mjs",
    app: "/tmp/dbgid/esm/app.min.mjs",
  },
];

// A copy, as the page or process that ran both bundles holds it.
function load(capture: Capture): void {
  g._sentryDebugIds = { ...capture.ids };
}

function thrownIn(capture: Capture): Error {
  const error = new TypeError(
    "Cannot read properties of undefined (reading 'missing')",
  );
  error.stack = capture.thrown;
  return error;
}

describe("the file to debug id map", () => {
  it.each(ENGINES)(
    "$name: names the bundle each snippet ran in",
    ({ capture, vendor, app }) => {
      load(capture);
      expect(debugIdsByFile()).toEqual(
        new Map([
          [vendor, VENDOR_ID],
          [app, APP_ID],
        ]),
      );
    },
  );

  it("is read again only when the number of entries changes", () => {
    const [vendorKey, appKey] = Object.keys(chromium.ids);
    const ids: Record<string, string> = { [vendorKey]: VENDOR_ID };
    g._sentryDebugIds = ids;
    const first = debugIdsByFile();
    expect(first.size).toBe(1);
    expect(debugIdsByFile()).toBe(first);
    ids[appKey] = APP_ID;
    expect(debugIdsByFile().get(`${HOST}/app.min.js?v=3`)).toBe(APP_ID);
  });

  it("is empty without _sentryDebugIds", () => {
    expect(debugIdsByFile().size).toBe(0);
  });
});

describe("debug_meta", () => {
  it.each(ENGINES)(
    "$name: names the bundle the error was thrown in",
    async ({ capture, app }) => {
      const h = start();
      load(capture);
      captureException(thrownIn(capture));
      await flush();
      expect(h.events()[0].debug_meta).toEqual({
        images: [{ type: "sourcemap", code_file: app, debug_id: APP_ID }],
      });
    },
  );

  it("keeps the images already there and adds each file once, from exceptions and threads", async () => {
    const h = start();
    load(chromium);
    const vendor = `${HOST}/vendor.min.js`;
    const app = `${HOST}/app.min.js?v=3`;
    const images = [
      { type: "sourcemap", code_file: app, debug_id: APP_ID },
      {
        type: "wasm",
        code_file: `${HOST}/app.wasm`,
        debug_id: "0d5b2f4e-61a3-4c8e-9f0a-3b7e2c1d4a56",
      },
    ];
    captureEvent({
      exception: {
        values: [
          {
            type: "Error",
            value: "boom",
            stacktrace: {
              frames: [
                { abs_path: vendor, lineno: 2 },
                { abs_path: app, lineno: 3 },
                { abs_path: app, lineno: 4 },
              ],
            },
          },
        ],
      },
      threads: {
        values: [
          {
            id: 1,
            stacktrace: {
              frames: [
                { abs_path: vendor, lineno: 2 },
                { abs_path: `${HOST}/other.js`, lineno: 1 },
              ],
            },
          },
        ],
      },
      debug_meta: { images },
    });
    await flush();
    expect(h.events()[0].debug_meta).toEqual({
      images: [
        ...images,
        { type: "sourcemap", code_file: vendor, debug_id: VENDOR_ID },
      ],
    });
    // The event passed in is left as it was.
    expect(images).toHaveLength(2);
  });

  it("reads the files of threads alone", async () => {
    const h = start();
    load(chromium);
    captureEvent({
      message: "stuck",
      threads: {
        values: [
          {
            stacktrace: {
              frames: [{ abs_path: `${HOST}/vendor.min.js`, lineno: 2 }],
            },
          },
        ],
      },
    });
    await flush();
    expect(h.events()[0].debug_meta).toEqual({
      images: [
        {
          type: "sourcemap",
          code_file: `${HOST}/vendor.min.js`,
          debug_id: VENDOR_ID,
        },
      ],
    });
  });

  it("is left out without _sentryDebugIds", async () => {
    const h = start();
    captureException(thrownIn(chromium));
    await flush();
    expect(h.events()[0]).not.toHaveProperty("debug_meta");
  });

  it("is left out when no frame's file has a debug id", async () => {
    const h = start();
    load(chromium);
    captureException(thrownIn(nodeCjs));
    await flush();
    expect(h.events()[0]).not.toHaveProperty("debug_meta");
  });

  const appKey = Object.keys(chromium.ids)[1];
  it.each([
    { what: "a string", value: "not a map" },
    { what: "a number", value: 42 },
    { what: "null", value: null },
    { what: "an array", value: [appKey] },
    { what: "ids that are not strings", value: { [appKey]: 42 } },
    { what: "an empty id", value: { [appKey]: "" } },
    {
      what: "keys that are not stacks",
      value: { "": APP_ID, "not a stack": APP_ID, "a@b": APP_ID },
    },
    {
      what: "a proxy that throws",
      value: new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("no keys");
          },
        },
      ),
    },
  ])(
    "ignores a _sentryDebugIds that is $what, without throwing",
    async ({ value }) => {
      const h = start();
      g._sentryDebugIds = value;
      expect(() => captureException(thrownIn(chromium))).not.toThrow();
      await flush();
      expect(h.events()).toHaveLength(1);
      expect(h.events()[0]).not.toHaveProperty("debug_meta");
    },
  );

  it("ignores a _sentryDebugIds that throws when read", async () => {
    const h = start();
    Object.defineProperty(globalThis, "_sentryDebugIds", {
      configurable: true,
      get() {
        throw new Error("not today");
      },
    });
    expect(() => captureException(thrownIn(chromium))).not.toThrow();
    await flush();
    expect(h.events()).toHaveLength(1);
    expect(h.events()[0]).not.toHaveProperty("debug_meta");
  });

  it("ignores frames and images it cannot read", async () => {
    const h = start();
    load(chromium);
    captureEvent({
      exception: {
        values: [
          null,
          { stacktrace: "frames" },
          { stacktrace: { frames: [null, 7, { abs_path: 9 }] } },
        ],
      } as never,
      threads: "none",
      debug_meta: { images: "none" } as never,
    });
    await flush();
    expect(h.events()).toHaveLength(1);
    expect(h.events()[0].debug_meta).toEqual({ images: "none" });
  });
});
