import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FIELD_TYPES as SERVER_FIELD_TYPES,
  LIKES as SERVER_LIKES,
  readDesired,
} from "../../src/lib/app-schema";
import { SCHEMA_COLORS as SERVER_COLORS } from "../../src/lib/schema-colors";
import {
  RULE_MATCHES as SERVER_MATCHES,
  RULE_SUBJECTS as SERVER_SUBJECTS,
} from "../../src/db/schema";
import {
  captureException,
  captureMessage,
  defineSchema,
  flush,
  init,
  type CaptureContext,
  type CheckSchema,
  type SchemaSpec,
} from "../src/index.js";
import {
  FIELD_TYPES,
  LIKES,
  RULE_MATCHES,
  RULE_SUBJECTS,
  SCHEMA_COLORS,
} from "../src/schema.js";
import { DSN, NO_INTEGRATIONS, recorder, reset, start } from "./helpers.js";

afterEach(reset);

const schema = defineSchema({
  levels: {
    "payment-failed": { like: "error", label: "Payment failed" },
    "slow-query": "warning",
    "cache.miss": { like: "trace", severity: 2, color: "grey" },
    "disk-full": { severity: 22 },
    audit: { label: "Audit" },
    error: { label: "Error", color: "red" },
  },
  categories: {
    billing: { label: "Billing", color: "plum", owner: "ana@example.com" },
    auth: {},
    search: { hidden: true },
  },
  fields: {
    route: { label: "Route", filterable: true },
    duration_ms: { type: "number", unit: "ms", label: "Duration" },
    retried: {},
  },
  rules: [
    { subject: "logger", value: "payments", category: "billing" },
    {
      subject: "tag",
      tagKey: "route",
      match: "starts",
      value: "/pay",
      level: "payment-failed",
    },
  ],
});

function startWith<const S extends SchemaSpec & CheckSchema<S>>(s: S) {
  const h = recorder();
  const statoss = init({
    dsn: DSN,
    integrations: NO_INTEGRATIONS,
    transport: h.transport,
    schema: s,
  });
  return { h, statoss };
}

describe("defineSchema", () => {
  it("returns the schema as given, as plain data", () => {
    const spec = { categories: ["billing", "auth"], fields: ["route"] };
    expect(defineSchema(spec)).toBe(spec);
    expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
  });

  it("is what the server reads as a desired schema", () => {
    const desired = readDesired(JSON.parse(JSON.stringify(schema)));
    const level = { op: "set", kind: "level" };
    expect(Object.fromEntries(desired.levels ?? [])).toEqual({
      "payment-failed": {
        ...level,
        key: "payment-failed",
        like: "error",
        label: "Payment failed",
      },
      "slow-query": { ...level, key: "slow-query", like: "warning" },
      "cache.miss": {
        ...level,
        key: "cache.miss",
        like: "trace",
        severity: 2,
        color: "grey",
      },
      "disk-full": { ...level, key: "disk-full", severity: 22 },
      audit: { ...level, key: "audit", label: "Audit" },
      error: { ...level, key: "error", label: "Error", color: "red" },
    });
    const category = { op: "set", kind: "category" };
    expect(Object.fromEntries(desired.categories ?? [])).toEqual({
      billing: {
        ...category,
        key: "billing",
        label: "Billing",
        color: "plum",
        owner: "ana@example.com",
      },
      auth: { ...category, key: "auth" },
      search: { ...category, key: "search", hidden: true },
    });
    const field = { op: "set", kind: "field" };
    expect(Object.fromEntries(desired.fields ?? [])).toEqual({
      route: { ...field, key: "route", label: "Route", filterable: true },
      duration_ms: {
        ...field,
        key: "duration_ms",
        type: "number",
        unit: "ms",
        label: "Duration",
      },
      retried: { ...field, key: "retried" },
    });
    expect(desired.rules).toEqual([
      {
        subject: "logger",
        tagKey: null,
        match: "is",
        value: "payments",
        level: null,
        category: "billing",
      },
      {
        subject: "tag",
        tagKey: "route",
        match: "starts",
        value: "/pay",
        level: "payment-failed",
        category: null,
      },
    ]);
  });

  it("reads lists of names the same way", () => {
    const desired = readDesired(
      defineSchema({ categories: ["billing", "auth"], fields: ["route"] }),
    );
    expect([...(desired.categories ?? []).keys()]).toEqual(["billing", "auth"]);
    expect([...(desired.fields ?? []).keys()]).toEqual(["route"]);
    // A kind left out is left alone, not emptied.
    expect(desired.levels).toBeNull();
    expect(desired.rules).toBeNull();
  });

  it("keeps the server's lists", () => {
    expect(LIKES).toEqual(SERVER_LIKES);
    expect(SCHEMA_COLORS).toEqual(SERVER_COLORS);
    expect(RULE_SUBJECTS).toEqual(SERVER_SUBJECTS);
    expect(RULE_MATCHES).toEqual(SERVER_MATCHES);
    expect(FIELD_TYPES).toEqual(SERVER_FIELD_TYPES);
  });
});

describe("init with a schema", () => {
  it("sends each level as the Sentry level it ranks like", async () => {
    const { h, statoss } = startWith(schema);
    statoss.captureMessage("a", "payment-failed");
    statoss.captureMessage("b", "slow-query");
    statoss.captureMessage("c", "cache.miss");
    statoss.captureMessage("d", "disk-full");
    statoss.captureMessage("e", "audit");
    statoss.captureMessage("f", "error");
    statoss.captureMessage("g", { level: "info" });
    await flush();
    expect(h.events().map((e) => [e.message, e.level, e.tags])).toEqual([
      ["a", "error", { "statoss.level": "payment-failed" }],
      ["b", "warning", { "statoss.level": "slow-query" }],
      ["c", "debug", { "statoss.level": "cache.miss" }],
      ["d", "fatal", { "statoss.level": "disk-full" }],
      ["e", "error", { "statoss.level": "audit" }],
      ["f", "error", undefined],
      ["g", "info", undefined],
    ]);
  });

  it("sends the category and fields as tags", async () => {
    const { h, statoss } = startWith(schema);
    statoss.captureException(new Error("Card declined"), {
      level: "payment-failed",
      category: "billing",
      fields: { route: "/pay", duration_ms: 2400, retried: true },
      tags: { order: 7 },
    });
    statoss.captureEvent(
      { message: "Synced", tags: { route: "/own" } },
      { category: "auth", fields: { route: "/sync", retried: false } },
    );
    await flush();
    const [exception, event] = h.events();
    expect(exception.level).toBe("error");
    expect(exception.tags).toEqual({
      order: "7",
      route: "/pay",
      duration_ms: "2400",
      retried: "true",
      "statoss.level": "payment-failed",
      "statoss.category": "billing",
    });
    // The event's own tags win, as they do over the context's tags.
    expect(event.tags).toEqual({
      route: "/own",
      retried: "false",
      "statoss.category": "auth",
    });
  });

  it("lets fields win over the context's tags, never over statoss. tags", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = start({ debug: true });
    captureException(new Error("x"), {
      tags: { route: "/tag" },
      fields: { route: "/field", "statoss.level": "sneaky", nested: {} },
      category: "billing",
    } as CaptureContext);
    await flush();
    expect(h.events()[0].tags).toEqual({
      route: "/field",
      "statoss.category": "billing",
    });
    const messages = warn.mock.calls.map((c) => String(c[1]));
    expect(messages).toContain(
      'Ignored field "statoss.level": fields are not empty and do not start statoss.',
    );
    expect(messages).toContain(
      'Ignored field "nested": its value should be a string, number or boolean.',
    );
    warn.mockRestore();
  });

  it("lets `levels` win over the schema for the names it holds", async () => {
    const h = start({
      schema: { levels: { "payment-failed": "warning", audit: "info" } },
      levels: { "payment-failed": "fatal" },
    });
    captureMessage("a", "payment-failed");
    captureMessage("b", "audit");
    await flush();
    expect(h.events().map((e) => e.level)).toEqual(["fatal", "info"]);
  });

  it("logs what it cannot send, in debug mode", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const odd = {
      levels: {
        Loud: "error",
        "level-names-stop-at-thirty-two-xx": "error",
        shout: "critical",
      },
      categories: ["billing", "Sign in"],
    } as unknown as SchemaSpec;
    const h = start({ debug: true, schema: odd });
    captureMessage("a", "shout");
    await flush();
    expect(h.events()[0]).toMatchObject({
      level: "error",
      tags: { "statoss.level": "shout" },
    });
    const messages = warn.mock.calls.map((c) => String(c[1]));
    expect(messages).toEqual(
      expect.arrayContaining([
        'Ignored level "Loud" in the schema: use 1 to 32 lowercase letters, digits, dots, dashes or underscores.',
        'Ignored level "level-names-stop-at-thirty-two-xx" in the schema: use 1 to 32 lowercase letters, digits, dots, dashes or underscores.',
        'Level "shout" in the schema: like should be fatal, error, warning, info, debug, trace; sent as error.',
        'Category "Sign in" in the schema cannot be sent: use 1 to 64 lowercase letters, digits, dots, dashes or underscores.',
      ]),
    );
    warn.mockRestore();
  });

  it("returns the capture functions with or without a schema, and never throws", async () => {
    const off = init();
    expect(off.captureMessage("x")).toMatch(/^[0-9a-f]{32}$/);
    expect(init(null as never).captureException(new Error("x"))).toMatch(
      /^[0-9a-f]{32}$/,
    );
    const h = recorder();
    const untyped = init({
      dsn: DSN,
      integrations: NO_INTEGRATIONS,
      transport: h.transport,
      levels: { "payment-failed": "error" },
    });
    const id = untyped.captureMessage("Card declined", "payment-failed");
    await flush();
    expect(h.events()).toMatchObject([
      {
        event_id: id,
        level: "error",
        tags: { "statoss.level": "payment-failed" },
      },
    ]);
  });
});

describe("name rules", () => {
  it("sends levels of up to 32 characters and categories of up to 64", async () => {
    const h = start();
    const level32 = "l".repeat(32);
    const category64 = "c".repeat(64);
    captureMessage("a", { level: level32, category: category64 });
    captureMessage("b", { level: `${level32}x`, category: `${category64}x` });
    await flush();
    expect(h.events().map((e) => [e.level, e.tags])).toEqual([
      ["error", { "statoss.level": level32, "statoss.category": category64 }],
      ["info", undefined],
    ]);
  });
});
