import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureMessage, flush } from "../src/index.js";
import { selectorFor } from "../src/integrations/browser.js";
import { rejectionMode } from "../src/integrations/handlers.js";
import {
  detectRuntime,
  describeRuntime,
  parseUserAgent,
} from "../src/runtime.js";
import { NO_INTEGRATIONS, reset, start } from "./helpers.js";
import { userAgents } from "./fixtures/stacks.js";

afterEach(async () => {
  await reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const crumbs = async (h: ReturnType<typeof start>) => {
  captureMessage("look");
  await flush();
  return h.events().at(-1)?.breadcrumbs?.values ?? [];
};

describe("console breadcrumbs", () => {
  it("records calls, keeps the originals running, and restores them", async () => {
    const original = console.warn;
    const calls: unknown[][] = [];
    console.warn = (...args: unknown[]) => calls.push(args);
    const patched = console.warn;
    const h = start({ integrations: { ...NO_INTEGRATIONS, console: true } });
    expect(console.warn).not.toBe(patched);
    console.warn("disk at", 91, "%", { mount: "/" });
    console.assert(true, "fine");
    console.assert(false, "broken", 2);
    // Node's console.assert reports through console.warn: the call still happens, once.
    expect(calls).toEqual([
      ["disk at", 91, "%", { mount: "/" }],
      ["Assertion failed: broken", 2],
    ]);
    const values = await crumbs(h);
    expect(values.map((c) => [c.category, c.level, c.message])).toEqual([
      ["console", "warning", 'disk at 91 % {"mount":"/"}'],
      ["console", "error", "Assertion failed: broken 2"],
    ]);
    expect(h.events()[0].sdk?.integrations).toEqual(["Console"]);
    await reset();
    expect(console.warn).toBe(patched);
    console.warn = original;
  });

  it("does not record the SDK's own debug output", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const h = start({
      debug: true,
      integrations: { ...NO_INTEGRATIONS, console: true },
    });
    const values = await crumbs(h);
    expect(
      values.filter((c) => String(c.message).includes("[StatOSS]")),
    ).toEqual([]);
  });
});

describe("fetch breadcrumbs", () => {
  it("records method, URL without secrets and status, and passes results through", async () => {
    const fake = vi.fn(async (input: unknown) => {
      if (String(input).includes("down")) throw new TypeError("fetch failed");
      return { status: String(input).includes("missing") ? 404 : 200 };
    });
    vi.stubGlobal("fetch", fake);
    const h = start({ integrations: { ...NO_INTEGRATIONS, fetch: true } });
    const response = await fetch(
      "https://api.example.com/orders?page=2&token=s3cret#frag",
      {
        method: "post",
      },
    );
    expect(response.status).toBe(200);
    await fetch(new URL("https://user:pw@api.example.com/missing"));
    await expect(fetch("https://down.example.com/")).rejects.toThrow(
      "fetch failed",
    );
    // The SDK's own endpoint is left out.
    await fetch("https://ingest.example.com/api/42/envelope/");
    expect(fake).toHaveBeenCalledTimes(4);
    const values = await crumbs(h);
    expect(values.map((c) => [c.level, c.data])).toEqual([
      [
        "info",
        {
          method: "POST",
          url: "https://api.example.com/orders?page=2&token=[Filtered]",
          status_code: 200,
        },
      ],
      [
        "warning",
        {
          method: "GET",
          url: "https://api.example.com/missing",
          status_code: 404,
        },
      ],
      ["error", { method: "GET", url: "https://down.example.com/" }],
    ]);
    await reset();
    expect(globalThis.fetch).toBe(fake);
  });
});

function fakeBrowser(href = "https://shop.example.com/") {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const target = {
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    removeEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((f) => f !== fn),
      );
    },
  };
  const location = { href, origin: new URL(href).origin };
  const history = {
    pushState: (_state: unknown, _title: string, url: string) => {
      location.href = new URL(url, location.href).href;
    },
    replaceState: (_state: unknown, _title: string, url: string) => {
      location.href = new URL(url, location.href).href;
    },
  };
  const docListeners = new Map<string, ((event: unknown) => void)[]>();
  const document = {
    visibilityState: "visible",
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      docListeners.set(type, [...(docListeners.get(type) ?? []), fn]);
    },
    removeEventListener: (type: string, fn: (event: unknown) => void) => {
      docListeners.set(
        type,
        (docListeners.get(type) ?? []).filter((f) => f !== fn),
      );
    },
  };
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("document", document);
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", history);
  vi.stubGlobal("navigator", { userAgent: userAgents.chromium });
  vi.stubGlobal("addEventListener", target.addEventListener);
  vi.stubGlobal("removeEventListener", target.removeEventListener);
  const dispatch = (type: string, event: unknown) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  const click = (target: unknown) => {
    for (const fn of docListeners.get("click") ?? []) fn({ target });
  };
  return {
    location,
    history,
    dispatch,
    click,
    listeners,
    docListeners,
    document,
  };
}

function element(
  tag: string,
  attrs: Record<string, string> = {},
  parent?: unknown,
) {
  return {
    tagName: tag.toUpperCase(),
    id: attrs.id ?? "",
    className: attrs.class ?? "",
    parentElement: parent,
    getAttribute: (name: string) => attrs[name] ?? null,
  };
}

describe("browser breadcrumbs", () => {
  it("records navigation through pushState, replaceState and popstate", async () => {
    const b = fakeBrowser("https://shop.example.com/");
    const h = start({ integrations: { ...NO_INTEGRATIONS, navigation: true } });
    b.history.pushState({}, "", "/cart?coupon=X&session=abc");
    b.history.replaceState({}, "", "/cart?coupon=X&session=abc");
    b.location.href = "https://shop.example.com/checkout";
    b.dispatch("popstate", {});
    const values = await crumbs(h);
    expect(values.map((c) => [c.category, c.data])).toEqual([
      ["navigation", { from: "/", to: "/cart?coupon=X&session=[Filtered]" }],
      [
        "navigation",
        { from: "/cart?coupon=X&session=[Filtered]", to: "/checkout" },
      ],
    ]);
  });

  it("records clicks with a short selector, once a second per element", async () => {
    const b = fakeBrowser();
    const h = start({ integrations: { ...NO_INTEGRATIONS, clicks: true } });
    const body = element("body");
    const app = element("div", { id: "app" }, body);
    const button = element(
      "button",
      { class: "btn primary big extra", type: "submit" },
      app,
    );
    b.click(button);
    b.click(button);
    b.click(app);
    const values = await crumbs(h);
    expect(values.map((c) => [c.category, c.message])).toEqual([
      ["ui.click", 'body > div#app > button.btn.primary.big[type="submit"]'],
      ["ui.click", "body > div#app"],
    ]);
  });

  it("keeps selectors short", () => {
    let el: unknown = element("html");
    for (let i = 0; i < 8; i++)
      el = element("section", { class: `level-${i} very-long-class-name` }, el);
    const selector = selectorFor(el);
    expect(selector.length).toBeLessThanOrEqual(80);
    expect(selector.endsWith("section.level-7.very-long-class-name")).toBe(
      true,
    );
  });

  it("adds the page request and browser contexts, and {{auto}} only with sendDefaultPii", async () => {
    fakeBrowser("https://shop.example.com/cart?token=abc#x");
    expect(detectRuntime()).toBe("browser");
    const h = start();
    captureMessage("hi");
    await flush();
    const [event] = h.events();
    expect(event.platform).toBe("javascript");
    expect(event.request).toEqual({
      url: "https://shop.example.com/cart?token=[Filtered]",
      headers: { "User-Agent": userAgents.chromium },
    });
    expect(event.contexts).toEqual({
      browser: { name: "Chrome", version: "153.0.8010.12" },
      os: { name: "Linux" },
    });
    expect(event.user).toBeUndefined();
    expect(event.server_name).toBeUndefined();
    await reset();
    const h2 = start({ sendDefaultPii: true });
    captureMessage("hi");
    await flush();
    expect(h2.events()[0].user).toEqual({ ip_address: "{{auto}}" });
  });

  it("sends client reports when the page is hidden", async () => {
    const b = fakeBrowser();
    const h = start({ sampleRate: 0 });
    captureMessage("sampled out");
    await new Promise((r) => setTimeout(r, 0));
    b.document.visibilityState = "hidden";
    for (const fn of b.docListeners.get("visibilitychange") ?? []) fn({});
    await flush();
    expect(h.reports()[0].discarded_events).toEqual([
      { reason: "sample_rate", category: "error", quantity: 1 },
    ]);
  });
});

describe("global handlers", () => {
  it("captures browser errors, cross-origin script errors and rejections", async () => {
    const b = fakeBrowser();
    const h = start({
      integrations: { ...NO_INTEGRATIONS, globalHandlers: true },
    });
    const error = new Error("render failed");
    error.stack =
      "Error: render failed\n    at render (https://shop.example.com/app.js:1:10)";
    b.dispatch("error", { error, message: "Uncaught Error: render failed" });
    b.dispatch("error", {
      error: null,
      message: "Script error.",
      filename: "https://cdn.example.com/widget.js",
      lineno: 0,
      colno: 0,
    });
    b.dispatch("unhandledrejection", { reason: 404 });
    await flush();
    const values = h.events().map((e) => e.exception!.values[0]);
    expect(values[0]).toMatchObject({
      type: "Error",
      value: "render failed",
      mechanism: { type: "onerror", handled: false },
    });
    expect(values[1]).toEqual({
      type: "Error",
      value: "Script error.",
      mechanism: { type: "onerror", handled: false, synthetic: true },
      stacktrace: {
        frames: [
          {
            filename: "/widget.js",
            abs_path: "https://cdn.example.com/widget.js",
            function: "?",
            in_app: false,
          },
        ],
      },
    });
    expect(values[2]).toEqual({
      type: "UnhandledRejection",
      value: "Non-Error promise rejection captured with value: 404",
      mechanism: {
        type: "onunhandledrejection",
        handled: false,
        synthetic: true,
      },
    });
    expect(h.events().map((e) => e.level)).toEqual(["error", "error", "error"]);
    await reset();
    expect(b.listeners.get("error")).toEqual([]);
  });

  it("captures Node's uncaught exceptions and rejections, and leaves exiting to the app's own handler", async () => {
    const proc = new EventEmitter() as EventEmitter & {
      exit: ReturnType<typeof vi.fn>;
    };
    proc.exit = vi.fn();
    const appHandler = vi.fn();
    proc.on("uncaughtException", appHandler);
    proc.on("unhandledRejection", appHandler);
    Object.assign(proc, {
      versions: process.versions,
      version: process.version,
    });
    vi.stubGlobal("process", proc);
    const h = start({
      integrations: { ...NO_INTEGRATIONS, globalHandlers: true },
    });
    proc.emit("uncaughtException", new Error("boom"));
    proc.emit("unhandledRejection", new Error("nobody waited"));
    await flush();
    expect(
      h.events().map((e) => [e.level, e.exception!.values[0].mechanism]),
    ).toEqual([
      ["fatal", { type: "onuncaughtexception", handled: false }],
      ["error", { type: "onunhandledrejection", handled: false }],
    ]);
    expect(appHandler).toHaveBeenCalledTimes(2);
    expect(proc.exit).not.toHaveBeenCalled();
    await reset();
    expect(proc.listenerCount("uncaughtException")).toBe(1);
  });

  it("exits with 1 after sending when the app has no handler", async () => {
    const proc = new EventEmitter() as EventEmitter & {
      exit: ReturnType<typeof vi.fn>;
    };
    proc.exit = vi.fn();
    Object.assign(proc, {
      versions: process.versions,
      version: process.version,
    });
    vi.stubGlobal("process", proc);
    const printed = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const h = start({
      integrations: { ...NO_INTEGRATIONS, globalHandlers: true },
    });
    const error = new Error("fatal");
    proc.emit("uncaughtException", error);
    // Set before sending starts, so an early natural exit still reports failure.
    expect((proc as unknown as { exitCode?: number }).exitCode).toBe(1);
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(1));
    expect(h.events()).toHaveLength(1);
    expect(printed).toHaveBeenCalledWith(error);
  });

  it("reads Node's --unhandled-rejections mode, the command line over NODE_OPTIONS", () => {
    const mode = (execArgv: string[], NODE_OPTIONS = "") =>
      rejectionMode({ execArgv, env: { NODE_OPTIONS } });
    expect(mode([])).toBe("throw");
    expect(mode(["--unhandled-rejections=warn"])).toBe("warn");
    expect(mode(["--unhandled-rejections", "strict"])).toBe("strict");
    expect(
      mode([], "--max-old-space-size=512 --unhandled-rejections=none"),
    ).toBe("none");
    expect(
      mode(
        ["--unhandled-rejections=warn-with-error-code"],
        "--unhandled-rejections=none",
      ),
    ).toBe("warn-with-error-code");
    expect(mode(["--unhandled-rejections=bogus"])).toBe("throw");
  });
});

describe("runtime detection", () => {
  it("is Node here, with runtime, os and device contexts", () => {
    expect(detectRuntime()).toBe("node");
    const info = describeRuntime();
    expect(info.platform).toBe("node");
    expect(info.contexts.runtime).toEqual({
      name: "node",
      version: process.version,
    });
    expect(info.contexts.device).toMatchObject({ arch: process.arch });
    expect(typeof info.serverName).toBe("string");
  });

  it("recognises Deno, Bun, Workers, Vercel Edge and web workers without touching what is missing", () => {
    vi.stubGlobal("Deno", {
      version: { deno: "2.9.6" },
      build: { os: "linux", arch: "x86_64" },
    });
    expect(detectRuntime()).toBe("deno");
    expect(describeRuntime("deno").contexts).toEqual({
      runtime: { name: "deno", version: "2.9.6" },
      os: { name: "Linux" },
      device: { arch: "x86_64" },
    });
    vi.unstubAllGlobals();
    vi.stubGlobal("Bun", { version: "1.4.2" });
    expect(detectRuntime()).toBe("bun");
    expect(describeRuntime("bun").contexts.runtime).toEqual({
      name: "bun",
      version: "1.4.2",
    });
    vi.unstubAllGlobals();
    vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
    expect(detectRuntime()).toBe("cloudflare");
    vi.unstubAllGlobals();
    vi.stubGlobal("EdgeRuntime", "edge-runtime");
    expect(detectRuntime()).toBe("vercel-edge");
    expect(describeRuntime("vercel-edge")).toMatchObject({
      platform: "javascript",
      browserLike: false,
      contexts: { runtime: { name: "vercel-edge" } },
    });
    vi.unstubAllGlobals();
    vi.stubGlobal("WorkerGlobalScope", function WorkerGlobalScope() {});
    vi.stubGlobal("importScripts", () => undefined);
    expect(detectRuntime()).toBe("worker");
    expect(describeRuntime("worker").browserLike).toBe(true);
    vi.unstubAllGlobals();
    vi.stubGlobal("process", undefined);
    const withoutProcess = detectRuntime();
    vi.unstubAllGlobals();
    expect(withoutProcess).toBe("unknown");
  });

  it("reads common user agents", () => {
    expect(parseUserAgent(userAgents.firefox)).toEqual({
      browser: { name: "Firefox", version: "155.0" },
      os: { name: "Linux" },
    });
    expect(parseUserAgent(userAgents.webkit)).toEqual({
      browser: { name: "Safari", version: "26.6" },
      os: { name: "macOS", version: "10.15.7" },
    });
    expect(
      parseUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
      ),
    ).toEqual({
      browser: { name: "Chrome", version: "131.0.6778.73" },
      os: { name: "iOS", version: "18.1" },
    });
    expect(
      parseUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
      ),
    ).toEqual({
      browser: { name: "Edge", version: "141.0.0.0" },
      os: { name: "Windows", version: "10.0" },
    });
  });
});
