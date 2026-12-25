import { describe, expect, it } from "vitest";
import { parseStack } from "../src/stack.js";
import type { StackFrame } from "../src/types.js";
import {
  bun,
  chromium,
  deno,
  firefox,
  node,
  webkit,
} from "./fixtures/stacks.js";

const APP = "http://localhost:5173/static/js/main.8f3a2b1c.js?v=3";
const APP_PATH = "/static/js/main.8f3a2b1c.js";
const WIDGET = "http://localhost:5173/node_modules/@acme/widget/index.js";
const SRV = "/tmp/stackgen/srv/scenarios.mjs";

// The newest frame (the one that threw) is last.
function newest(frames: StackFrame[], n = 1): StackFrame[] {
  return frames.slice(-n);
}

describe("V8 (Chromium)", () => {
  it("parses named frames oldest first, with path and URL", () => {
    const frames = parseStack(chromium.named);
    expect(frames.map((f) => f.function)).toEqual([
      "?",
      "grab",
      "namedScenario",
      "outerCall",
      "innerThrow",
    ]);
    expect(newest(frames)[0]).toEqual({
      filename: APP_PATH,
      abs_path: APP,
      function: "innerThrow",
      lineno: 10,
      colno: 9,
      in_app: true,
    });
  });

  it("keeps method, constructor and async names", () => {
    expect(newest(parseStack(chromium.method))[0].function).toBe(
      "Cart.checkout",
    );
    expect(newest(parseStack(chromium.ctor))[0].function).toBe("new Cart");
    expect(parseStack(chromium.async).map((f) => f.function)).toEqual([
      "asyncOuter",
      "asyncInner",
    ]);
  });

  it("points eval frames at the call site", () => {
    const frames = parseStack(chromium.eval);
    expect(newest(frames, 2)).toEqual([
      {
        filename: APP_PATH,
        abs_path: APP,
        function: "eval",
        lineno: 28,
        colno: 20,
        in_app: true,
      },
      {
        filename: APP_PATH,
        abs_path: APP,
        function: "evalled",
        lineno: 28,
        colno: 20,
        in_app: true,
      },
    ]);
    expect(newest(parseStack(chromium["function-ctor"]))[0]).toMatchObject({
      function: "eval",
      lineno: 29,
      colno: 29,
    });
  });

  it("marks native frames and node_modules as not in the app", () => {
    const map = parseStack(chromium["native-map"]);
    expect(map.find((f) => f.function === "Array.map")).toEqual({
      filename: "<anonymous>",
      abs_path: "<anonymous>",
      function: "Array.map",
      in_app: false,
    });
    const library = parseStack(chromium.library);
    expect(library.find((f) => f.function === "Object.render")).toMatchObject({
      filename: "/node_modules/@acme/widget/index.js",
      abs_path: WIDGET,
      in_app: false,
    });
    expect(newest(library)[0]).toMatchObject({
      function: "appCallback",
      in_app: true,
    });
  });
});

describe("SpiderMonkey (Firefox)", () => {
  it("parses fn@url frames", () => {
    const frames = parseStack(firefox.named);
    expect(frames.map((f) => f.function)).toEqual([
      "?",
      "grab",
      "namedScenario",
      "outerCall",
      "innerThrow",
    ]);
    expect(newest(frames)[0]).toEqual({
      filename: APP_PATH,
      abs_path: APP,
      function: "innerThrow",
      lineno: 10,
      colno: 9,
      in_app: true,
    });
  });

  it("drops the async marker and points eval and Function at the call line", () => {
    expect(parseStack(firefox.async).map((f) => f.function)).toEqual([
      "?",
      "asyncOuter",
      "asyncInner",
    ]);
    expect(newest(parseStack(firefox.eval))[0]).toEqual({
      filename: APP_PATH,
      abs_path: "http://localhost:5173/static/js/main.8f3a2b1c.js?v=3",
      function: "evalled",
      lineno: 28,
      in_app: true,
    });
    expect(newest(parseStack(firefox["function-ctor"]))[0]).toMatchObject({
      function: "anonymous",
      lineno: 29,
    });
  });

  it("handles a scoped package path with an @ in it", () => {
    const frames = parseStack(firefox.library);
    expect(frames.find((f) => f.function === "render")).toMatchObject({
      abs_path: WIDGET,
      lineno: 3,
      colno: 12,
      in_app: false,
    });
  });
});

describe("JavaScriptCore (Safari)", () => {
  it("parses frames, including global code", () => {
    const frames = parseStack(webkit.named);
    expect(frames.map((f) => f.function)).toEqual([
      "global code",
      "grab",
      "namedScenario",
      "outerCall",
      "innerThrow",
    ]);
    // Safari leaves the query out of stack URLs.
    expect(newest(frames)[0]).toEqual({
      filename: APP_PATH,
      abs_path: "http://localhost:5173/static/js/main.8f3a2b1c.js",
      function: "innerThrow",
      lineno: 10,
      colno: 18,
      in_app: true,
    });
  });

  it("keeps [native code] frames as not in the app and skips frames with no location", () => {
    const map = parseStack(webkit["native-map"]);
    expect(map.find((f) => f.function === "map")).toEqual({
      filename: "[native code]",
      abs_path: "[native code]",
      function: "map",
      in_app: false,
    });
    const evalled = parseStack(webkit.eval);
    expect(evalled.map((f) => f.function)).toEqual([
      "global code",
      "grab",
      "?",
      "eval",
    ]);
    expect(parseStack(webkit.async).map((f) => f.function)).toEqual([
      "asyncOuter",
      "asyncInner",
    ]);
  });
});

describe("Node", () => {
  it("reads file URLs as paths and marks node: internals", () => {
    const frames = parseStack(node.named);
    expect(frames[0]).toMatchObject({
      function: "asyncRunEntryPointWithESMLoader",
      filename: "node:internal/modules/run_main",
      in_app: false,
    });
    expect(newest(frames)[0]).toEqual({
      filename: SRV,
      abs_path: SRV,
      function: "innerThrow",
      lineno: 13,
      colno: 9,
      in_app: true,
    });
  });

  it("marks node_modules, node:fs and native frames", () => {
    const library = parseStack(node.library);
    expect(library.find((f) => f.function === "Object.render")).toMatchObject({
      filename: "/tmp/stackgen/node_modules/@acme/widget/index.js",
      in_app: false,
    });
    const internal = parseStack(node.internal);
    expect(
      internal.filter((f) => f.filename === "node:fs").map((f) => f.in_app),
    ).toEqual([false, false]);
    const cjs = parseStack(node.cjs);
    expect(cjs.slice(-3).map((f) => [f.function, f.in_app])).toEqual([
      ["Object.<anonymous>", true],
      ["loadConfig", true],
      ["JSON.parse", false],
    ]);
    expect(newest(parseStack(node.timer), 4)[0]).toMatchObject({
      function: "Timeout.onTimer [as _onTimeout]",
      in_app: true,
    });
  });
});

describe("Bun", () => {
  it("handles line-only locations, native: and unknown frames", () => {
    expect(parseStack(bun.named)[0]).toEqual({
      filename: SRV,
      abs_path: SRV,
      function: "?",
      lineno: 18,
      in_app: true,
    });
    expect(
      parseStack(bun["native-map"]).find((f) => f.function === "map"),
    ).toMatchObject({
      filename: "native",
      lineno: 1,
      in_app: false,
    });
    expect(
      parseStack(bun.internal).find((f) => f.function === "readFileSync"),
    ).toEqual({
      filename: "unknown",
      abs_path: "unknown",
      function: "readFileSync",
      in_app: false,
    });
    // "at <parse> (:0)" names no file and is dropped; "<anonymous>" reads "?".
    expect(parseStack(bun.cjs).map((f) => f.function)).toEqual([
      "?",
      "loadConfig",
      "parse",
    ]);
  });
});

describe("Deno", () => {
  it("marks ext: and node: internals", () => {
    const frames = parseStack(deno.timer);
    expect(frames.filter((f) => f.in_app).map((f) => f.function)).toEqual([
      "Timeout.onTimer [as _onTimeout]",
      "grab",
      "?",
      "innerThrow",
    ]);
    expect(frames[0]).toMatchObject({
      filename: "ext:core/01_core.js",
      in_app: false,
    });
    expect(
      parseStack(deno.cjs).find((f) => f.function === "Module._compile"),
    ).toMatchObject({
      filename: "node:module",
      in_app: false,
    });
  });
});

describe("in_app for other sources", () => {
  it.each([
    ["    at foo (chrome-extension://abcdef/content.js:1:2)", false],
    ["foo@moz-extension://1234-5678/content.js:1:2", false],
    ["foo@safari-web-extension://ABCD/content.js:1:2", false],
    ["foo@webkit-masked-url://hidden/:1:2", false],
    [
      "    at captureException (/app/node_modules/@statoss/sdk/dist/esm/index.js:60:12)",
      false,
    ],
    [
      "    at init (https://esm.sh/@statoss/sdk@0.1.0/es2022/sdk.mjs:1:200)",
      false,
    ],
    ["    at serve (https://jsr.io/@std/http/1.0.0/server.ts:12:3)", false],
    ["    at handler (file:///home/me/app/main.ts:4:9)", true],
    [
      "    at Page (webpack-internal:///(app-pages-browser)/./src/app/page.tsx:12:11)",
      true,
    ],
    ["    at render (C:\\app\\src\\view.js:3:4)", true],
  ])("%s -> in_app %s", (line, inApp) => {
    const frames = parseStack(line);
    expect(frames).toHaveLength(1);
    expect(frames[0].in_app).toBe(inApp);
  });

  it("keeps the 50 frames closest to the throw", () => {
    const lines = Array.from(
      { length: 80 },
      (_, i) => `    at f${i} (/app/x.js:${i + 1}:1)`,
    );
    const frames = parseStack(`Error: deep\n${lines.join("\n")}`);
    expect(frames).toHaveLength(50);
    expect(frames[49].function).toBe("f0");
    expect(frames[0].function).toBe("f49");
  });

  it("returns nothing for missing or odd input", () => {
    expect(parseStack(undefined)).toEqual([]);
    expect(parseStack("")).toEqual([]);
    expect(parseStack("Error: contact me@example.com")).toEqual([]);
  });
});
