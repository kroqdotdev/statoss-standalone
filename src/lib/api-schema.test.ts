import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as listApps } from "@/app/api/v1/apps/route";
import { GET as getSchema } from "@/app/api/v1/apps/[app]/schema/route";
import { POST as planRoute } from "@/app/api/v1/apps/[app]/schema/plan/route";
import { POST as applyRoute } from "@/app/api/v1/apps/[app]/schema/apply/route";
import { GET as changesRoute } from "@/app/api/v1/apps/[app]/schema/changes/route";
import { POST as undoRoute } from "@/app/api/v1/apps/[app]/schema/changes/[changeId]/undo/route";
import { POST as mcpRoute } from "@/app/api/v1/mcp/route";
import { openDb } from "@/db";
import {
  app,
  auditEvent,
  schemaChange,
  statusPage,
  type App,
} from "@/db/schema";
import { createApiKey } from "./api-keys";
import { createApp } from "./apps";
import { setClickHouseForTests } from "./clickhouse";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 8, 12);

let db: ReturnType<typeof testDb>["db"];
let web: App;
const keys = { write: "", read: "", other: "" };

function key(
  name: string,
  access: "read" | "write",
  pageId: string | null = null,
): string {
  const made = createApiKey(
    db,
    { userId: "u1", name, access, pageId, createdBy: "u1" },
    T,
  );
  if ("error" in made) throw new Error(made.error);
  return made.secret;
}

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  const made = createApp(db, "u1", { name: "Web", pageId: "p1" }, T);
  if ("error" in made) throw new Error(made.error);
  web = made.app;
  keys.write = key("CI", "write");
  keys.read = key("Read", "read");
  keys.other = key("Other", "write");
});

afterEach(() => {
  vi.unstubAllEnvs();
  setClickHouseForTests(undefined);
});

type Body = Record<string, unknown> & {
  error?: { code: string; message: string };
};

/** Calls a route with a key, as a request from outside would. */
async function call(
  route: (request: Request, ctx: never) => Promise<Response>,
  secret: string,
  params: Record<string, string> = {},
  body?: unknown,
  query = "",
): Promise<{ status: number; body: Body }> {
  const res = await route(
    new Request(`https://statoss.test/api/v1/apps/x${query}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve(params) } as never,
  );
  return { status: res.status, body: (await res.json()) as Body };
}

const plan = (secret: string, changes: unknown, ref = "web") =>
  call(planRoute, secret, { app: ref }, { changes });
const apply = (secret: string, handle: unknown, ref = "web") =>
  call(applyRoute, secret, { app: ref }, { handle });
const undo = (secret: string, changeId: string, ref = "web") =>
  call(undoRoute, secret, { app: ref, changeId }, {});

/** Plans and applies changes with the write key; the answer to apply. */
async function change(changes: unknown[]) {
  const planned = await plan(keys.write, changes);
  expect(planned.status, JSON.stringify(planned.body)).toBe(200);
  const applied = await apply(keys.write, planned.body.handle);
  expect(applied.status, JSON.stringify(applied.body)).toBe(200);
  return applied.body as {
    change: { id: string; summary: string; undoOf: string | null };
    schema: { version: number; categories: Array<Record<string, unknown>> };
  };
}

const BILLING = {
  op: "set",
  kind: "category",
  key: "billing",
  label: "Billing",
  color: "plum",
  owner: "owner@example.com",
};

describe("reading apps and schemas", () => {
  it("lists the key's apps and reads a schema by id or slug", async () => {
    const listed = await call(listApps, keys.write);
    expect(listed).toEqual({
      status: 200,
      body: {
        apps: [
          {
            id: web.id,
            name: "Web",
            slug: "web",
            num: web.num,
            platform: null,
            pageId: "p1",
            projectId: web.projectId,
            errorsShare: 50,
            repository: null,
            createdAt: new Date(T).toISOString(),
          },
        ],
      },
    });
    const bySlug = await call(getSchema, keys.write, { app: "web" });
    expect(bySlug.status).toBe(200);
    expect(bySlug.body).toMatchObject({
      app: { id: web.id, slug: "web" },
      version: 0,
      categories: [],
      fields: [],
      rules: [],
    });
    expect(
      (bySlug.body.levels as Array<{ key: string }>).map((l) => l.key),
    ).toEqual(["fatal", "error", "warning", "info", "debug"]);
    const byId = await call(getSchema, keys.write, { app: web.id });
    expect(byId.body).toEqual(bySlug.body);
    expect((await call(getSchema, keys.write, { app: "nope" })).status).toBe(
      404,
    );
  });
});

describe("plan and apply", () => {
  it("plans without writing, applies by handle once, and records it", async () => {
    const planned = await plan(keys.write, [BILLING]);
    expect(planned.status).toBe(200);
    expect(planned.body).toMatchObject({
      version: 0,
      summary: "Added the category billing",
      effects: [{ what: "category billing", action: "added", before: null }],
      warnings: [],
      confirm: false,
    });
    expect(planned.body.expiresAt).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect(
      (await call(getSchema, keys.write, { app: "web" })).body.categories,
    ).toEqual([]);

    const applied = await apply(keys.write, planned.body.handle);
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({
      change: {
        actor: expect.stringMatching(/^API key CI \(sk_.*\.\.\.\)$/),
        via: "api",
        summary: "Added the category billing",
        undoOf: null,
      },
      effects: [{ what: "category billing", action: "added" }],
      schema: {
        version: 1,
        categories: [
          {
            key: "billing",
            label: "Billing",
            color: "plum",
            owner: { id: "u1", email: "owner@example.com" },
            kept: true,
            firstSeen: null,
          },
        ],
      },
    });
    const id = (applied.body.change as { id: string }).id;
    // The key's maker is who made the change.
    expect(
      db.select().from(schemaChange).where(eq(schemaChange.id, id)).get()
        ?.actorId,
    ).toBe("u1");
    // A handle is good once.
    expect((await apply(keys.write, planned.body.handle)).status).toBe(404);

    const history = await call(
      changesRoute,
      keys.write,
      { app: "web" },
      undefined,
      "?limit=5",
    );
    expect(history.body).toMatchObject({
      changes: [
        {
          id,
          via: "api",
          undoneAt: null,
          effects: [{ what: "category billing", action: "added" }],
        },
      ],
    });
    // Teams with the audit log get the change there.
    expect(
      db
        .select()
        .from(auditEvent)
        .where(eq(auditEvent.action, "schema.changed"))
        .all(),
    ).toMatchObject([
      {
        teamId: "u1",
        actorId: "u1",
        targetType: "app",
        targetId: web.id,
        targetLabel: "Web",
        detail: "Added the category billing",
      },
    ]);
  });

  it("refuses another key's plan, and a plan made before a later change", async () => {
    const mine = await plan(keys.write, [BILLING]);
    const theirs = await apply(keys.other, mine.body.handle);
    expect(theirs.status).toBe(404);
    expect(theirs.body.error?.code).toBe("not_found");
    const first = await plan(keys.write, [{ ...BILLING, label: "Money" }]);
    await change([{ op: "keep", kind: "category", key: "shop" }]);
    const late = await apply(keys.write, first.body.handle);
    expect(late).toMatchObject({
      status: 409,
      body: {
        error: {
          code: "conflict",
          message: "The schema changed since the plan; plan again.",
        },
      },
    });
  });

  it("says why changes do not read, with a 400", async () => {
    expect((await plan(keys.write, [])).body.error).toEqual({
      code: "bad_request",
      message: "changes is empty.",
    });
    expect(
      (await call(planRoute, keys.write, { app: "web" }, {})).body.error
        ?.message,
    ).toBe("changes must be a list of changes.");
    const builtIn = await plan(keys.write, [
      { op: "set", kind: "level", key: "error", severity: 18 },
    ]);
    expect(builtIn.status).toBe(400);
    expect(builtIn.body.error?.message).toBe(
      "The built-in level error keeps severity 17.",
    );
    const nothing = await plan(keys.write, [
      { op: "merge", kind: "category", key: "a", into: "b" },
    ]);
    expect(nothing.status).toBe(404);
    expect(nothing.body.error?.message).toBe("There is no category a.");
    expect((await apply(keys.write, "")).body.error?.message).toBe(
      "handle is required: the one plan gave.",
    );
  });

  it("leaves a rule change for the scheduler to read into the issues, without asking ClickHouse", async () => {
    const asked: string[] = [];
    setClickHouseForTests({
      async query(sql) {
        asked.push(sql);
        return [];
      },
      async insert() {},
    });
    const rulesOf = () => {
      const row = db.select().from(app).where(eq(app.id, web.id)).get()!;
      return { read: row.rulesRead, version: row.rulesVersion };
    };
    const added = await change([
      {
        op: "add_rule",
        rule: {
          subject: "logger",
          match: "is",
          value: "payments",
          category: "billing",
        },
      },
    ]);
    // rereadChanged picks up an app whose rules read is behind its rules.
    expect(rulesOf()).toEqual({ read: 0, version: 1 });
    expect((await undo(keys.write, added.change.id)).status).toBe(200);
    expect(rulesOf()).toEqual({ read: 0, version: 2 });
    expect(asked).toEqual([]);
  });
});

describe("undo", () => {
  it("undoes a change, and refuses one with a later change on top", async () => {
    const first = await change([BILLING]);
    const second = await change([{ ...BILLING, label: "Money" }]);
    const blocked = await undo(keys.write, first.change.id);
    expect(blocked).toMatchObject({
      status: 409,
      body: {
        error: {
          code: "conflict",
          message:
            "Changed since: the category billing. Undo the later change first.",
        },
      },
    });
    const undone = await undo(keys.write, second.change.id);
    expect(undone.status).toBe(200);
    expect(undone.body).toMatchObject({
      change: {
        via: "api",
        undoOf: second.change.id,
        summary: "Undid: Changed the category billing",
      },
      schema: {
        version: 3,
        categories: [{ key: "billing", label: "Billing" }],
      },
    });
    expect((await undo(keys.write, second.change.id)).body.error).toEqual({
      code: "conflict",
      message: "That change is already undone.",
    });
    expect((await undo(keys.write, "nope")).status).toBe(404);
    const history = await call(changesRoute, keys.write, { app: "web" });
    expect(
      (history.body.changes as Array<{ id: string; undoneAt: string | null }>)
        .filter((c) => c.undoneAt !== null)
        .map((c) => c.id),
    ).toEqual([second.change.id]);
    expect(
      db
        .select()
        .from(auditEvent)
        .where(eq(auditEvent.action, "schema.undone"))
        .all(),
    ).toMatchObject([
      { targetId: web.id, detail: "Undid: Changed the category billing" },
    ]);
  });
});

describe("the history's limit", () => {
  it("answers a 400 outside 1 to 100, as the other lists do", async () => {
    for (const limit of ["0", "101", "-1", "x", "1.5"]) {
      const res = await call(
        changesRoute,
        keys.write,
        { app: "web" },
        undefined,
        `?limit=${limit}`,
      );
      expect(res.status, limit).toBe(400);
      expect(res.body.error).toEqual({
        code: "bad_request",
        message: "limit is a whole number from 1 to 100.",
      });
    }
    for (const limit of ["", "1", "100"])
      expect(
        (
          await call(
            changesRoute,
            keys.write,
            { app: "web" },
            undefined,
            limit === "" ? "" : `?limit=${limit}`,
          )
        ).status,
        limit,
      ).toBe(200);
  });
});

describe("who may", () => {
  it("lets a read key read and nothing more", async () => {
    expect((await call(listApps, keys.read)).status).toBe(200);
    expect((await call(getSchema, keys.read, { app: "web" })).status).toBe(200);
    expect((await call(changesRoute, keys.read, { app: "web" })).status).toBe(
      200,
    );
    const planned = await plan(keys.write, [BILLING]);
    const done = await change([{ op: "keep", kind: "category", key: "shop" }]);
    for (const res of [
      await plan(keys.read, [BILLING]),
      await apply(keys.read, planned.body.handle),
      await undo(keys.read, done.change.id),
    ])
      expect(res).toMatchObject({
        status: 403,
        body: { error: { code: "read_only" } },
      });
  });

  it("keeps a key limited to a page to that page's apps", async () => {
    db.insert(statusPage)
      .values({ id: "p9", userId: "u1", name: "Shop", slug: "shop" })
      .run();
    const shop = createApp(db, "u1", { name: "Shop", pageId: "p9" }, T);
    if ("error" in shop) throw new Error(shop.error);
    const paged = key("Shop CI", "write", "p9");
    const listed = await call(listApps, paged);
    expect(
      (listed.body.apps as Array<{ slug: string }>).map((a) => a.slug),
    ).toEqual(["shop"]);
    expect((await call(getSchema, paged, { app: "shop" })).status).toBe(200);
    for (const res of [
      await call(getSchema, paged, { app: "web" }),
      await call(getSchema, paged, { app: web.id }),
      await plan(paged, [BILLING], "web"),
      await call(changesRoute, paged, { app: "web" }),
    ])
      expect(res).toMatchObject({
        status: 404,
        body: { error: { message: "No such app for this key." } },
      });
  });
});

describe("the keyed MCP endpoint", () => {
  async function mcp(secret: string, method: string, params?: unknown) {
    const res = await mcpRoute(
      new Request("https://statoss.test/api/v1/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    return (await res.json()) as {
      result: {
        tools?: Array<{ name: string; annotations: Record<string, unknown> }>;
        content?: Array<{ text: string }>;
        isError?: boolean;
      };
    };
  }

  async function tool(secret: string, name: string, args: unknown) {
    const answer = await mcp(secret, "tools/call", { name, arguments: args });
    const text = answer.result.content?.[0].text ?? "";
    return {
      error: answer.result.isError === true,
      text,
      json: () => JSON.parse(text) as Record<string, unknown>,
    };
  }

  const SCHEMA_TOOLS = [
    "list_apps",
    "get_app_schema",
    "list_schema_changes",
    "plan_schema_change",
    "apply_schema_change",
    "undo_schema_change",
  ];

  it("offers the schema tools, and to a read key only the reading ones", async () => {
    const names = async (secret: string) =>
      ((await mcp(secret, "tools/list")).result.tools ?? []).map((t) => t.name);
    expect(await names(keys.write)).toEqual(
      expect.arrayContaining(SCHEMA_TOOLS),
    );
    const read = await names(keys.read);
    expect(read).toEqual(
      expect.arrayContaining([
        "list_apps",
        "get_app_schema",
        "list_schema_changes",
      ]),
    );
    expect(read).not.toContain("plan_schema_change");
  });

  it("marks apply and undo destructive, and the reading tools read-only", async () => {
    const tools = (await mcp(keys.write, "tools/list")).result.tools ?? [];
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    for (const name of ["list_apps", "get_app_schema", "list_schema_changes"])
      expect(hints[name]).toEqual({
        readOnlyHint: true,
        openWorldHint: false,
      });
    expect(hints.plan_schema_change).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    for (const name of ["apply_schema_change", "undo_schema_change"])
      expect(hints[name]).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      });
  });

  it("plans, applies and undoes, as the API does", async () => {
    const apps = await tool(keys.write, "list_apps", {});
    expect(JSON.parse(apps.text)).toMatchObject([{ id: web.id, slug: "web" }]);
    const planned = await tool(keys.write, "plan_schema_change", {
      appId: "web",
      changes: [
        BILLING,
        { op: "merge", kind: "category", key: "biling", into: "billing" },
      ],
    });
    // The merge names a category that is not there.
    expect(planned).toMatchObject({
      error: true,
      text: "Change 2: There is no category biling.",
    });
    const good = await tool(keys.write, "plan_schema_change", {
      appId: web.id,
      changes: [BILLING],
    });
    expect(good.error, good.text).toBe(false);
    const handle = good.json().handle;
    const applied = await tool(keys.write, "apply_schema_change", {
      appId: "web",
      handle,
    });
    expect(applied.error, applied.text).toBe(false);
    expect(applied.json()).toMatchObject({
      change: { via: "mcp", summary: "Added the category billing" },
      schema: { version: 1, categories: [{ key: "billing" }] },
    });
    const again = await tool(keys.write, "apply_schema_change", {
      appId: "web",
      handle,
    });
    expect(again.error).toBe(true);
    const schema = await tool(keys.write, "get_app_schema", { appId: "web" });
    expect(schema.json()).toMatchObject({ version: 1 });
    // The history reads as the API's, and gives the id undo takes.
    const listed = await tool(keys.write, "list_schema_changes", {
      appId: "web",
    });
    const rest = await call(changesRoute, keys.write, { app: "web" });
    expect(JSON.parse(listed.text)).toEqual(rest.body.changes);
    const [latest] = JSON.parse(listed.text) as Array<{ id: string }>;
    expect(latest.id).toBe((applied.json().change as { id: string }).id);
    const undone = await tool(keys.write, "undo_schema_change", {
      appId: "web",
      changeId: latest.id,
    });
    expect(undone.json()).toMatchObject({
      change: { via: "mcp" },
      schema: { version: 2, categories: [] },
    });
    expect(
      db.select({ via: schemaChange.via }).from(schemaChange).all(),
    ).toEqual([{ via: "mcp" }, { via: "mcp" }]);
    const after = await tool(keys.write, "list_schema_changes", {
      appId: "web",
      limit: 1,
    });
    expect(JSON.parse(after.text)).toMatchObject([{ undoOf: latest.id }]);
    // A limit outside 1 to 100 is refused, as the route does.
    const bad = await tool(keys.write, "list_schema_changes", {
      appId: "web",
      limit: 500,
    });
    expect(bad.error).toBe(true);
    expect(bad.text).toBe("limit is a whole number from 1 to 100.");
  });
});

describe("a whole schema from code", () => {
  it("plans the changes the server works out, applies them, then says no change", async () => {
    const desired = {
      levels: { "payment-failed": { like: "error", label: "Payment failed" } },
      categories: { billing: { label: "Billing" } },
      fields: { route: { filterable: true } },
    };
    const first = await call(
      planRoute,
      keys.write,
      { app: "web" },
      { desired },
    );
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      summary:
        "Added the level payment-failed; Added the category billing; Added the field route",
      changes: [
        expect.objectContaining({ op: "set", key: "payment-failed" }),
        expect.objectContaining({ op: "set", key: "billing" }),
        expect.objectContaining({ op: "set", key: "route" }),
      ],
    });
    const applied = await apply(keys.write, first.body.handle);
    expect(applied.status).toBe(200);
    const again = await call(
      planRoute,
      keys.write,
      { app: "web" },
      { desired },
    );
    expect(again.body).toMatchObject({
      handle: null,
      summary: "No change",
      changes: [],
    });
  });

  it("refuses both kinds at once, a bad prune and a bad schema", async () => {
    const both = await call(
      planRoute,
      keys.write,
      { app: "web" },
      { desired: {}, changes: [] },
    );
    expect(both).toMatchObject({
      status: 400,
      body: { error: { message: "Send changes or desired, not both." } },
    });
    expect(
      (
        await call(
          planRoute,
          keys.write,
          { app: "web" },
          { desired: {}, prune: "yes" },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          planRoute,
          keys.write,
          { app: "web" },
          { desired: { tables: {} } },
        )
      ).body,
    ).toMatchObject({ error: { code: "bad_request" } });
    // A read key may not plan, whole schema or not.
    expect(
      (await call(planRoute, keys.read, { app: "web" }, { desired: {} }))
        .status,
    ).toBe(403);
  });
});
