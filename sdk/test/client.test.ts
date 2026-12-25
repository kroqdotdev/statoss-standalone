import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addBreadcrumb,
  captureEvent,
  captureException,
  captureMessage,
  close,
  flush,
  init,
  lastEventId,
  setContext,
  setExtra,
  setTag,
  setTags,
  setUser,
  withScope,
} from "../src/index.js";
import { DSN, NO_INTEGRATIONS, reset, start } from "./helpers.js";

afterEach(reset);

describe("capturing", () => {
  it("returns the event id and remembers it", async () => {
    const h = start();
    const id = captureMessage("hello");
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(lastEventId()).toBe(id);
    await flush();
    expect(h.events()[0].event_id).toBe(id);
    expect(h.envelopes()[0].header.event_id).toBe(id);
  });

  it("builds an exception event with mechanism and frames", async () => {
    const h = start({
      environment: "staging",
      release: "shop@1.4.0",
      dist: "7",
    });
    const error = new TypeError("bad input");
    error.stack =
      "TypeError: bad input\n    at check (/srv/app/src/check.js:3:9)";
    captureException(error);
    await flush();
    const [event] = h.events();
    expect(event).toMatchObject({
      platform: "node",
      level: "error",
      environment: "staging",
      release: "shop@1.4.0",
      dist: "7",
      exception: {
        values: [
          {
            type: "TypeError",
            value: "bad input",
            mechanism: { type: "generic", handled: true },
            stacktrace: {
              frames: [
                {
                  filename: "/srv/app/src/check.js",
                  abs_path: "/srv/app/src/check.js",
                  function: "check",
                  lineno: 3,
                  colno: 9,
                  in_app: true,
                },
              ],
            },
          },
        ],
      },
      sdk: { name: "statoss.javascript", integrations: [] },
    });
    expect(typeof event.timestamp).toBe("number");
    expect(event.contexts?.runtime).toMatchObject({
      name: "node",
      version: process.version,
    });
  });

  it("sends causes as linked exceptions, the thrown one last", async () => {
    const h = start();
    const root = new Error("connection refused");
    captureException(new Error("could not load cart", { cause: root }));
    await flush();
    const values = h.events()[0].exception!.values;
    expect(values.map((v) => [v.value, v.mechanism])).toEqual([
      [
        "connection refused",
        {
          type: "chained",
          handled: true,
          source: "cause",
          exception_id: 1,
          parent_id: 0,
        },
      ],
      [
        "could not load cart",
        { type: "generic", handled: true, exception_id: 0 },
      ],
    ]);
  });

  it("turns non-errors into synthetic exceptions", async () => {
    const h = start();
    captureException("just a string");
    captureException({ code: 7, reason: "nope" });
    await flush();
    const [a, b] = h.events();
    expect(a.exception!.values[0]).toEqual({
      type: "Error",
      value: "just a string",
      mechanism: { type: "generic", handled: true, synthetic: true },
    });
    expect(b.exception!.values[0].value).toBe(
      "Object captured as exception with keys: code, reason",
    );
    expect(b.extra).toEqual({ __serialized__: { code: 7, reason: "nope" } });
  });

  it("takes a captured event as given and keeps its id", async () => {
    const h = start();
    const id = captureEvent({
      event_id: "c".repeat(32),
      message: "manual",
      level: "warning",
      breadcrumbs: [{ message: "sentry-style array" }] as never,
      logger: "jobs",
      modules: { express: "4.0.0" },
    });
    await flush();
    expect(id).toBe("c".repeat(32));
    const [event] = h.events();
    expect(event).toMatchObject({
      level: "warning",
      logger: "jobs",
      modules: { express: "4.0.0" },
    });
    expect(event.breadcrumbs).toEqual({
      values: [{ message: "sentry-style array" }],
    });
  });

  it("does nothing, and never throws, before init or when disabled", async () => {
    expect(captureException(new Error("x"))).toMatch(/^[0-9a-f]{32}$/);
    expect(await flush()).toBe(false);
    const transport = vi.fn();
    init({ dsn: DSN, enabled: false, transport });
    captureMessage("x");
    await flush();
    expect(transport).not.toHaveBeenCalled();
  });

  it("stops after close", async () => {
    const h = start();
    captureMessage("before");
    expect(await close()).toBe(true);
    captureMessage("after");
    await flush();
    expect(h.events().map((e) => e.message)).toEqual(["before"]);
  });
});

describe("scope", () => {
  it("merges scope, init tags and the context argument, the argument winning", async () => {
    const h = start({
      tags: { region: "eu", shard: 3 },
      initialScope: { user: { id: "u1" }, extra: { plan: "pro" } },
    });
    setTag("region", "us");
    setTags({ build: "abc", empty: undefined });
    setExtra("cart", { items: [{ sku: "A1", qty: 2 }] });
    setContext("order", { id: 99 });
    setUser({ id: "u2", email: "a@example.com" });
    captureMessage("checkout failed", {
      level: "warning",
      tags: { region: "ap" },
      extra: { attempt: 2 },
      contexts: { order: { id: 100 } },
      user: { username: "ann" },
      fingerprint: ["checkout", "{{ default }}"],
    });
    await flush();
    const [event] = h.events();
    expect(event.level).toBe("warning");
    expect(event.tags).toEqual({ region: "ap", shard: "3", build: "abc" });
    expect(event.extra).toEqual({
      plan: "pro",
      cart: { items: [{ sku: "A1", qty: 2 }] },
      attempt: 2,
    });
    expect(event.contexts?.order).toEqual({ id: 100 });
    expect(event.user).toEqual({
      id: "u2",
      email: "a@example.com",
      username: "ann",
    });
    expect(event.fingerprint).toEqual(["checkout", "{{ default }}"]);
  });

  it("isolates withScope, also across awaits", async () => {
    const h = start();
    setTag("where", "outside");
    const result = await withScope(async (scope) => {
      scope.setTag("where", "inside");
      scope.setLevel("debug");
      await new Promise((r) => setTimeout(r, 5));
      captureMessage("in scope");
      return 7;
    });
    expect(result).toBe(7);
    captureMessage("out of scope");
    await flush();
    const [inside, outside] = h.events();
    expect([inside.tags?.where, inside.level]).toEqual(["inside", "debug"]);
    expect([outside.tags?.where, outside.level]).toEqual(["outside", "info"]);
  });

  it("keeps concurrent withScope calls apart", async () => {
    const h = start();
    await Promise.all(
      ["a", "b"].map((name, i) =>
        withScope(async (scope) => {
          scope.setTag("job", name);
          await new Promise((r) => setTimeout(r, 10 - i * 5));
          captureMessage(`job ${name}`);
        }),
      ),
    );
    await flush();
    expect(
      h
        .events()
        .map((e) => [e.message, e.tags?.job])
        .sort(),
    ).toEqual([
      ["job a", "a"],
      ["job b", "b"],
    ]);
  });

  // Two requests at once, each with its own user, both capturing after an await.
  async function twoRequests(useScopeArgument: boolean) {
    await Promise.all(
      ["alice", "bob"].map((name, i) =>
        withScope(async (scope) => {
          scope.setUser({ id: name });
          captureMessage(`${name} before await`);
          await new Promise((r) => setTimeout(r, 10 - i * 5));
          if (useScopeArgument) scope.captureMessage(`${name} after await`);
          else captureMessage(`${name} after await`);
        }),
      ),
    );
    await flush();
  }

  const users = (h: ReturnType<typeof start>) =>
    Object.fromEntries(h.events().map((e) => [e.message, e.user?.id ?? null]));

  it("never lends one request's scope to another without AsyncLocalStorage", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const builtin = vi
      .spyOn(process, "getBuiltinModule")
      .mockReturnValue(undefined as never);
    const h = start({ debug: true });
    await twoRequests(false);
    // After an await the copy is no longer current: no user, and never the other one.
    expect(users(h)).toEqual({
      "alice before await": "alice",
      "bob before await": "bob",
      "alice after await": null,
      "bob after await": null,
    });
    await reset();
    const h2 = start();
    await twoRequests(true);
    expect(users(h2)).toMatchObject({
      "alice after await": "alice",
      "bob after await": "bob",
    });
    builtin.mockRestore();
    const warnings = warn.mock.calls.filter((c) =>
      String(c[1]).startsWith("withScope cannot isolate across awaits"),
    );
    expect(warnings).toHaveLength(1);
    warn.mockRestore();
  });

  it("keeps each request's user across awaits with AsyncLocalStorage", async () => {
    const h = start();
    await twoRequests(false);
    expect(users(h)).toEqual({
      "alice before await": "alice",
      "bob before await": "bob",
      "alice after await": "alice",
      "bob after await": "bob",
    });
  });

  it("finds AsyncLocalStorage on globalThis, as Next.js and Vercel Edge provide it", async () => {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    const builtin = vi
      .spyOn(process, "getBuiltinModule")
      .mockReturnValue(undefined as never);
    vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
    const h = start();
    await twoRequests(false);
    builtin.mockRestore();
    vi.unstubAllGlobals();
    expect(users(h)).toMatchObject({
      "alice after await": "alice",
      "bob after await": "bob",
    });
  });

  it("rethrows what the callback throws and leaves the scope", () => {
    start();
    expect(() =>
      withScope((scope) => {
        scope.setTag("x", "1");
        throw new Error("app error");
      }),
    ).toThrow("app error");
  });
});

describe("levels and categories", () => {
  it("sends a custom level as its mapped Sentry level with a tag", async () => {
    const h = start({
      levels: { "payment-failed": "error", "slow-query": "warning" },
    });
    captureMessage("card declined", "payment-failed");
    captureMessage("query took 4 s", {
      level: "slow-query",
      category: "db.postgres",
    });
    captureMessage("unmapped", "audit.login");
    captureException(new Error("x"), { level: "fatal", category: "billing" });
    await flush();
    expect(h.events().map((e) => [e.level, e.tags])).toEqual([
      ["error", { "statoss.level": "payment-failed" }],
      [
        "warning",
        { "statoss.level": "slow-query", "statoss.category": "db.postgres" },
      ],
      ["error", { "statoss.level": "audit.login" }],
      ["fatal", { "statoss.category": "billing" }],
    ]);
  });

  it("ignores invalid names, quietly unless debug is on", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = start({
      levels: { Bad: "error", ok: "loud" as never, fine: "info" },
    });
    captureMessage("a", { level: "Payment Failed", category: "Has Spaces" });
    captureMessage("b", { level: "x".repeat(65) });
    captureMessage("c", "fine");
    await flush();
    expect(h.events().map((e) => [e.level, e.tags])).toEqual([
      ["info", undefined],
      ["info", undefined],
      ["info", { "statoss.level": "fine" }],
    ]);
    expect(warn).not.toHaveBeenCalled();

    await reset();
    start({ debug: true, levels: { Bad: "error" } });
    captureMessage("d", { category: "Has Spaces" });
    await flush();
    const messages = warn.mock.calls.map((c) => String(c[1]));
    expect(messages.some((m) => m.startsWith('Ignored level "Bad"'))).toBe(
      true,
    );
    expect(
      messages.some((m) => m.startsWith('Ignored category "Has Spaces"')),
    ).toBe(true);
    warn.mockRestore();
  });

  it("maps a custom level that beforeSend sets", async () => {
    const h = start({
      levels: { "payment-failed": "fatal" },
      beforeSend: (event) => ({ ...event, level: "payment-failed" }),
    });
    captureMessage("x");
    await flush();
    expect(h.events()[0]).toMatchObject({
      level: "fatal",
      tags: { "statoss.level": "payment-failed" },
    });
  });
});

describe("beforeSend and sampling", () => {
  it("lets beforeSend change, drop or delay events", async () => {
    const h = start({
      beforeSend: async (event, hint) => {
        await new Promise((r) => setTimeout(r, 1));
        if (event.message === "drop me") return null;
        if (hint.originalException instanceof Error) {
          return { ...event, tags: { ...event.tags, seen: true as never } };
        }
        return event;
      },
    });
    captureMessage("drop me");
    captureException(new Error("keep me"));
    await flush();
    const events = h.events();
    expect(events).toHaveLength(1);
    expect(events[0].tags).toEqual({ seen: "true" });
    expect(h.reports()[0].discarded_events).toEqual([
      { reason: "before_send", category: "error", quantity: 1 },
    ]);
  });

  it("drops the event when beforeSend throws, without throwing", async () => {
    const h = start({
      beforeSend: () => {
        throw new Error("bug in beforeSend");
      },
    });
    captureMessage("x");
    await flush();
    expect(h.events()).toHaveLength(0);
    expect(h.reports()[0].discarded_events).toEqual([
      { reason: "internal_sdk_error", category: "error", quantity: 1 },
    ]);
  });

  it("samples by sampleRate and counts what it drops", async () => {
    const random = vi.spyOn(Math, "random");
    const h = start({ sampleRate: 0.25 });
    random
      .mockReturnValueOnce(0.1)
      .mockReturnValueOnce(0.9)
      .mockReturnValueOnce(0.3);
    captureMessage("kept");
    captureMessage("dropped 1");
    captureMessage("dropped 2");
    await flush();
    expect(h.events().map((e) => e.message)).toEqual(["kept"]);
    expect(h.reports()[0].discarded_events).toEqual([
      { reason: "sample_rate", category: "error", quantity: 2 },
    ]);
    random.mockRestore();
  });

  it("sends nothing at sampleRate 0 and ignores a rate out of range", async () => {
    const h = start({ sampleRate: 0 });
    captureMessage("x");
    await flush();
    expect(h.events()).toHaveLength(0);
    await reset();
    const h2 = start({ sampleRate: 7 });
    captureMessage("y");
    await flush();
    expect(h2.events()).toHaveLength(1);
  });
});

describe("dedupe", () => {
  it("drops the same error twice in a row, not one in between", async () => {
    const h = start({ integrations: { ...NO_INTEGRATIONS, dedupe: true } });
    const error = new Error("same");
    captureException(error);
    captureException(error);
    captureMessage("different");
    captureException(error);
    captureMessage("again");
    captureMessage("again", { fingerprint: ["other"] });
    await flush();
    expect(
      h.events().map((e) => e.message ?? e.exception?.values[0].value),
    ).toEqual(["same", "different", "same", "again", "again"]);
    expect(h.events()[0].sdk?.integrations).toEqual(["Dedupe"]);
    expect(h.reports()[0].discarded_events).toEqual([
      { reason: "event_processor", category: "error", quantity: 1 },
    ]);
  });
});

describe("breadcrumbs", () => {
  it("keeps the last maxBreadcrumbs, through beforeBreadcrumb", async () => {
    const h = start({
      maxBreadcrumbs: 3,
      beforeBreadcrumb: (crumb) =>
        crumb.category === "secret"
          ? null
          : { ...crumb, message: crumb.message?.toUpperCase() },
    });
    for (const n of [1, 2, 3, 4])
      addBreadcrumb({ category: "step", message: `step ${n}` });
    addBreadcrumb({ category: "secret", message: "hidden" });
    captureMessage("x");
    await flush();
    const crumbs = h.events()[0].breadcrumbs!.values;
    expect(crumbs.map((c) => c.message)).toEqual([
      "STEP 2",
      "STEP 3",
      "STEP 4",
    ]);
    expect(typeof crumbs[0].timestamp).toBe("number");
  });

  it("caps maxBreadcrumbs at 100 and allows 0", async () => {
    const h = start({ maxBreadcrumbs: 500 });
    for (let n = 0; n < 150; n++) addBreadcrumb({ message: String(n) });
    captureMessage("x");
    await flush();
    expect(h.events()[0].breadcrumbs!.values).toHaveLength(100);
    await reset();
    const h2 = start({ maxBreadcrumbs: 0 });
    addBreadcrumb({ message: "nope" });
    captureMessage("y");
    await flush();
    expect(h2.events()[0].breadcrumbs).toBeUndefined();
  });

  it("normalises breadcrumb data when it is recorded", async () => {
    const h = start();
    const data: Record<string, unknown> = { fn: () => 1, big: BigInt(10) };
    data.self = data;
    addBreadcrumb({ message: "odd data", data });
    captureMessage("x");
    await flush();
    expect(h.events()[0].breadcrumbs!.values[0].data).toEqual({
      fn: "[Function: fn]",
      big: "[BigInt: 10]",
      self: "[Circular ~]",
    });
  });
});
