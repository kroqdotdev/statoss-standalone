import { execFile } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  appRelease,
  artifactBundle,
  deploy,
  issue,
  issueActivity,
  type App,
} from "@/db/schema";
import { schemaResource } from "@/lib/api-schema";
import { createApiKey } from "@/lib/api-keys";
import { createApp } from "@/lib/apps";
import { setClickHouseForTests } from "@/lib/clickhouse";
import { applyGroups } from "@/lib/errors-sync";
import { ensureOwnTeam } from "@/lib/teams";
import { testDb } from "@/lib/test-db";
import { thrownFrames } from "../../intake/fixtures/helpers.ts";
import {
  Symbolicator,
  wanted,
  type SourceFiles,
} from "../../intake/symbolicate.ts";
import type { Io } from "../src/context.ts";
import { run } from "../src/main.ts";
import { routedFetch, serve, type Routed } from "./server.ts";

/**
 * The CLI against StatOSS's own route handlers and a fresh database: its
 * fetch goes to the handlers in this process (server.ts), so a schema
 * applied here is in the database after, and maps uploaded here are what
 * the server stored and intake's symbolicator reads.
 */

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const CLI = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const fixture = (name: string) =>
  fileURLToPath(new URL(`../src/fixtures/${name}`, import.meta.url));

let db: ReturnType<typeof testDb>["db"];
let web: App;
let tmp = "";
let key = "";
let routed: Routed;
let stored: Array<Record<string, unknown>>;

function makeKey(access: "read" | "write"): string {
  const made = createApiKey(
    db,
    {
      userId: "u1",
      name: `CLI ${access}`,
      access,
      pageId: null,
      createdBy: "u1",
    },
    Date.now(),
  );
  if ("error" in made) throw new Error(made.error);
  return made.secret;
}

beforeEach(() => {
  vi.stubEnv("STAFF_EMAILS", "owner@example.com");
  tmp = mkdtempSync(join(tmpdir(), "statoss-cli-"));
  // Uploaded chunks wait beside the database.
  vi.stubEnv("DB_PATH", join(tmp, "data", "statoss.db"));
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  const made = createApp(db, "u1", { name: "Web", pageId: "p1" }, Date.now());
  if ("error" in made) throw new Error(made.error);
  web = made.app;
  key = makeKey("write");
  stored = [];
  setClickHouseForTests({
    async query() {
      return [];
    },
    async insert(table, rows) {
      if (table === "errors.source_files")
        stored.push(...(rows as Array<Record<string, unknown>>));
    },
  });
  routed = routedFetch();
});

afterEach(() => {
  vi.unstubAllEnvs();
  setClickHouseForTests(undefined);
  rmSync(tmp, { recursive: true, force: true });
});

interface Ran {
  code: number;
  out: string[];
  err: string[];
}

async function cli(
  argv: string[],
  over: Partial<Io> & { answer?: string } = {},
): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const io: Io = {
    env: { STATOSS_URL: "https://statoss.test", STATOSS_API_KEY: key },
    cwd: tmp,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    interactive: false,
    ask: async (q) => {
      asked.push(q);
      return over.answer ?? "";
    },
    fetch: routed.fetch,
    sleep: async () => {},
    ...over,
  };
  const code = await run(argv, io);
  if (over.answer !== undefined)
    expect(asked).toEqual(["Apply these changes? [y/N] "]);
  return { code, out, err };
}

const SCHEMA = {
  levels: {
    "payment-failed": { like: "error", label: "Payment failed" },
    "slow-query": "warning",
  },
  categories: { billing: { label: "Billing", color: "plum" }, auth: {} },
  fields: {
    route: { label: "Route", filterable: true },
    duration_ms: { type: "number", unit: "ms", label: "Duration" },
  },
  rules: [{ subject: "logger", value: "payments", category: "billing" }],
};

function config(schema: unknown, app = "web", name = "statoss.config.mjs") {
  writeFileSync(
    join(tmp, name),
    `export default ${JSON.stringify({ app, schema }, null, 2)};\n`,
  );
}

const current = () => schemaResource(db, web);

describe("statoss schema", () => {
  it("prints the plan, asks, applies, and then has nothing to do", async () => {
    config(SCHEMA);
    const planned = await cli(["schema"]);
    expect(planned.code).toBe(0);
    expect(planned.out[0]).toBe("Plan for web: 7 changes");
    expect(planned.out).toContain("  added level payment-failed");
    expect(planned.out).toContain(
      '    label "Payment failed", color "blue", severity 18',
    );
    expect(planned.out).toContain("  added category billing");
    expect(planned.out).toContain('    label "Billing", color "plum"');
    expect(planned.out).toContain("  added field duration_ms");
    expect(planned.out).toContain(
      '  added rule when the logger is "payments": category billing',
    );
    expect(planned.out.at(-1)).toBe(
      "Not applied. Run statoss schema --apply to apply it.",
    );
    expect(current().categories).toEqual([]);

    // No terminal and no --yes: not applied.
    const noTerminal = await cli(["schema", "--apply"]);
    expect(noTerminal.code).toBe(2);
    expect(noTerminal.err).toEqual([
      "Not applied: there is no terminal to ask on. Pass --yes to apply.",
    ]);
    // A terminal, and a no.
    const no = await cli(["schema", "--apply"], {
      interactive: true,
      answer: "n",
    });
    expect(no.code).toBe(2);
    expect(no.out.at(-1)).toBe("Not applied.");
    expect(current().version).toBe(0);
    // A yes.
    const yes = await cli(["schema", "--apply"], {
      interactive: true,
      answer: "y",
    });
    expect(yes.code).toBe(0);
    expect(yes.out.at(-1)).toBe("Applied. web is at schema version 1.");
    const after = current();
    expect(after.levels.find((l) => l.key === "payment-failed")).toMatchObject({
      label: "Payment failed",
      like: "error",
      kept: true,
    });
    expect(after.levels.find((l) => l.key === "slow-query")).toMatchObject({
      like: "warning",
      kept: true,
    });
    expect(
      after.categories.map((c) => [c.key, c.label, c.color, c.kept]),
    ).toEqual([
      ["billing", "Billing", "plum", true],
      // A category with no label reads as its key.
      ["auth", "auth", expect.any(String), true],
    ]);
    expect(
      after.fields
        .filter((f) => !f.builtIn)
        .map((f) => [f.key, f.type, f.unit, f.filterable]),
    ).toEqual([
      ["route", "text", null, true],
      ["duration_ms", "number", "ms", false],
    ]);
    expect(after.rules).toMatchObject([
      { subject: "logger", value: "payments", category: "billing" },
    ]);

    const again = await cli(["schema", "--apply", "--yes"]);
    expect(again).toEqual({ code: 0, out: ["No change."], err: [] });
  });

  it("removes what the schema leaves out only with --prune", async () => {
    config(SCHEMA);
    expect((await cli(["schema", "--apply", "--yes"])).code).toBe(0);
    const { auth: _auth, ...categories } = SCHEMA.categories;
    void _auth;
    config({ ...SCHEMA, categories, rules: [] });
    expect((await cli(["schema", "--apply", "--yes"])).out).toEqual([
      "No change.",
    ]);
    const pruned = await cli(["schema", "--prune", "--apply", "--yes"]);
    expect(pruned.code).toBe(0);
    expect(pruned.out).toContain("  removed category auth");
    expect(pruned.out).toContain(
      '  removed rule when the logger is "payments": category billing',
    );
    expect(pruned.out.at(-1)).toBe("Applied. web is at schema version 2.");
    expect(current().categories.map((c) => c.key)).toEqual(["billing"]);
    expect(current().rules).toEqual([]);
  });

  it("reads a TypeScript config, and names the app by its id", async () => {
    writeFileSync(
      join(tmp, "statoss.config.ts"),
      `const schema: { categories: Record<string, { label?: string }> } = {
  categories: { billing: { label: "Billing" } },
};
export default { app: ${JSON.stringify(web.id)}, schema };
`,
    );
    const ran = await cli(["schema", "--yes", "--apply"]);
    expect(ran.out[0]).toBe(`Plan for ${web.id}: 1 change`);
    expect(ran.code).toBe(0);
    expect(current().categories.map((c) => c.key)).toEqual(["billing"]);
  });

  it("says what went wrong, and exits 1", async () => {
    expect(await cli(["schema"])).toEqual({
      code: 1,
      out: [],
      err: [
        "There is no statoss.config.ts here (or .mjs, .js, .json). Make one, or pass --config.",
      ],
    });
    config(SCHEMA);
    expect(
      (await cli(["schema"], { env: { STATOSS_URL: "https://statoss.test" } }))
        .err,
    ).toEqual(["Set STATOSS_API_KEY to a write API key, or pass --key."]);
    const read = makeKey("read");
    expect((await cli(["schema", "--key", read])).err).toEqual([
      "This key can only read.",
    ]);
    expect((await cli(["schema", "--app", "shop"])).err).toEqual([
      "No such app for this key.",
    ]);
    config({ tables: {} });
    expect((await cli(["schema"])).err).toEqual([
      "desired has no tables; it takes levels, categories, fields and rules.",
    ]);
    config({ levels: { "payment-failed": { like: "urgent" } } });
    expect((await cli(["schema"])).err[0]).toMatch(
      /^desired.levels.payment-failed: like must be one of/,
    );
    // Nothing of it reached the schema.
    expect(current().version).toBe(0);
  });
});

/** errors.source_files as the server wrote it, read as intake reads ClickHouse. */
function storedFiles(): SourceFiles {
  const find = (app: number, id: string, kind: string, name?: string) =>
    stored.findLast(
      (r) =>
        r.app_num === app &&
        r.debug_id === id &&
        r.kind === kind &&
        (name === undefined || r.name === name),
    )?.content as string | undefined;
  return {
    async map(app, id) {
      return find(app, id, "map") ?? null;
    },
    async source(app, id, index) {
      return find(app, id, "source", String(index)) ?? null;
    },
  };
}

/** Runs an injected bundle as `filename`; the debug IDs its snippet filed. */
function debugIdsOf(code: string, filename: string): string[] {
  const context: Record<string, unknown> = {};
  try {
    runInNewContext(code, context, { filename });
  } catch {
    // A bundle may throw once loaded; the snippet ran first.
  }
  return Object.values(context._sentryDebugIds as Record<string, string>);
}

function dist(): string {
  const root = join(tmp, "dist");
  mkdirSync(join(root, "chunks"), { recursive: true });
  const pairs: Array<[string, string]> = [
    ["orders.min.js", "orders.min.js"],
    ["chunks/strict.min.js", "strict.min.js"],
    ["app.min.js", "app.min.js"],
  ];
  for (const [to, from] of pairs) {
    copyFileSync(fixture(`${from}.txt`), join(root, to));
    copyFileSync(fixture(`${from}.map`), join(root, `${to}.map`));
  }
  writeFileSync(join(root, "plain.js"), "var a=1;\n");
  return root;
}

describe("statoss sourcemaps upload", () => {
  it("still uploads the rest when a file is left out, then exits 1", async () => {
    const root = dist();
    writeFileSync(
      join(root, "lost.js"),
      "var b=2;\n//# sourceMappingURL=lost.js.map\n",
    );
    const ran = await cli(["sourcemaps", "upload", "dist", "--app", "web"]);
    expect(ran.code).toBe(1);
    expect(ran.err).toEqual([
      "lost.js: its map lost.js.map is not there.",
      "1 file left out; see above.",
    ]);
    expect(ran.out.at(-1)).toBe("Stored 3 source maps.");
  });

  it("injects, uploads and stores maps that intake maps frames with", async () => {
    const root = dist();
    const ran = await cli([
      "sourcemaps",
      "upload",
      "dist",
      "--release",
      "web@1.4.0",
      "--app",
      "web",
    ]);
    expect(ran.err).toEqual([]);
    expect(ran.code).toBe(0);
    expect(ran.out[0]).toBe("Left out 1 file without a source map.");
    expect(ran.out[1]).toBe("Added debug IDs to 2 files; 1 had one already.");
    expect(ran.out[2]).toMatch(
      /^Uploading 3 source maps in 1 bundle \(\d+ KB\) to web, release web@1\.4\.0\.$/,
    );
    expect(ran.out[3]).toBe("Stored 3 source maps.");
    expect(ran.out).toHaveLength(4);

    // The server kept the bundle and made the release it named.
    expect(db.select().from(artifactBundle).all()).toMatchObject([
      { appId: web.id, maps: 3, release: "web@1.4.0" },
    ]);
    expect(db.select().from(appRelease).get()?.version).toBe("web@1.4.0");

    // The orders bundle, run, files the ID its map is stored under, and
    // its frames map back as intake's own test maps the bundle uninjected.
    const ordersJs = "/srv/app/dist/orders.min.js";
    const orders = readFileSync(join(root, "orders.min.js"), "utf8");
    const [ordersId] = debugIdsOf(orders, ordersJs);
    expect(ordersId).toBe("781e5403-5338-5969-83d1-1b6c9129dfb8");
    expect(
      stored
        .filter((r) => r.debug_id === ordersId)
        .map((r) => [r.app_num, r.kind, r.name]),
    ).toEqual([
      [web.num, "map", "~/orders.min.js.map"],
      [web.num, "source", "0"],
      [web.num, "source", "1"],
    ]);
    const frames = thrownFrames(orders, ordersJs, (c) =>
      (c.onOrder as (o: unknown) => void)({ lines: [{ qty: 1 }] }),
    );
    const event = (images: Array<[string, string]>, f: unknown[]) => ({
      exception: { values: [{ type: "TypeError", stacktrace: { frames: f } }] },
      debug_meta: {
        images: images.map(([code_file, debug_id]) => ({
          type: "sourcemap",
          code_file,
          debug_id,
        })),
      },
    });
    const symbolicator = new Symbolicator(storedFiles());
    const far = Date.now() + 60_000;
    await symbolicator.map(
      web.num,
      wanted(event([[ordersJs, ordersId]], frames))!,
      far,
    );
    expect(frames.map((f) => [f.function, f.filename, f.lineno])).toEqual([
      ["Object.i [as onOrder]", "../src/main.ts", 4],
      ["orderTotal", "../src/orders.ts", 12],
      ["lineTotal", "../src/orders.ts", 7],
    ]);

    // "use strict" on the code's line: the code moved within its line.
    const strictJs = "/srv/app/dist/chunks/strict.min.js";
    const strict = readFileSync(join(root, "chunks/strict.min.js"), "utf8");
    const [strictId] = debugIdsOf(strict, strictJs);
    const strictFrames = thrownFrames(strict, strictJs, (c) =>
      (c.price as (n: unknown) => number)(undefined),
    );
    await symbolicator.map(
      web.num,
      wanted(event([[strictJs, strictId]], strictFrames))!,
      far,
    );
    expect(strictFrames.at(-1)).toMatchObject({
      filename: "../src/strict.ts",
      lineno: 3,
      context_line: "  return n.amount * 2;",
    });

    // The bundle sentry-cli injected kept its ID and is stored under it.
    expect(
      stored.some((r) => r.debug_id === "bbb8bab9-824b-5f4e-af82-f7e6f537216e"),
    ).toBe(true);
    expect(readFileSync(join(root, "app.min.js"), "utf8")).toBe(
      readFileSync(fixture("app.min.js.txt"), "utf8"),
    );
  });

  it("changes nothing and sends nothing again for the same build", async () => {
    const root = dist();
    const args = ["sourcemaps", "upload", "dist", "--app", "web"];
    expect((await cli(args)).code).toBe(0);
    const files = [
      "orders.min.js",
      "orders.min.js.map",
      "chunks/strict.min.js",
    ].map((f) => readFileSync(join(root, f), "utf8"));
    const rows = stored.length;
    routed.calls.length = 0;
    const again = await cli(args);
    expect(again.code).toBe(0);
    expect(again.out[1]).toBe("Added debug IDs to 0 files; 3 had one already.");
    expect(again.out.at(-1)).toBe("Stored 3 source maps.");
    expect(
      ["orders.min.js", "orders.min.js.map", "chunks/strict.min.js"].map((f) =>
        readFileSync(join(root, f), "utf8"),
      ),
    ).toEqual(files);
    // The server knew the bundle by its checksum: no chunk went up.
    expect(routed.calls).toEqual([
      "GET /api/v1/apps",
      "GET /api/0/organizations/statoss/chunk-upload/",
      "POST /api/0/organizations/statoss/artifactbundle/assemble/",
    ]);
    expect(stored).toHaveLength(rows);
  });

  it("lists what it would do on a dry run, and touches nothing", async () => {
    const root = dist();
    const before = readFileSync(join(root, "orders.min.js"), "utf8");
    const ran = await cli(["sourcemaps", "upload", "dist", "--dry-run"], {
      env: {},
    });
    expect(ran.code).toBe(0);
    expect(ran.out).toEqual([
      "Dry run: nothing is changed or uploaded.",
      "Left out 1 file without a source map.",
      "Would add debug IDs to 2 files:",
      "  chunks/strict.min.js  chunks/strict.min.js.map  88a1ef48-e3c2-598a-a47b-d02cfe948093",
      "  orders.min.js  orders.min.js.map  781e5403-5338-5969-83d1-1b6c9129dfb8",
      "Have a debug ID already, left as they are:",
      "  app.min.js  app.min.js.map  bbb8bab9-824b-5f4e-af82-f7e6f537216e",
      expect.stringMatching(
        /^Would upload 3 source maps in 1 bundle \(\d+ KB\)\.$/,
      ),
    ]);
    expect(routed.calls).toEqual([]);
    expect(readFileSync(join(root, "orders.min.js"), "utf8")).toBe(before);
  });

  it("checks the key and the app before it changes a file", async () => {
    const root = dist();
    const before = readFileSync(join(root, "orders.min.js"), "utf8");
    expect(
      (await cli(["sourcemaps", "upload", "dist", "--app", "web"], { env: {} }))
        .err,
    ).toEqual(["Set STATOSS_API_KEY to a write API key, or pass --key."]);
    expect((await cli(["sourcemaps", "upload", "dist"])).err).toEqual([
      'Name the app with --app, or in statoss.config.ts (app: "web").',
    ]);
    expect(
      (await cli(["sourcemaps", "upload", "dist", "--app", "shop"])).err,
    ).toEqual(["No app shop for this key."]);
    expect(readFileSync(join(root, "orders.min.js"), "utf8")).toBe(before);
    expect(
      (await cli(["sourcemaps", "upload", "nowhere", "--app", "web"])).err,
    ).toEqual(["There is no directory nowhere."]);
  });
});

describe("statoss releases", () => {
  it("makes, finalizes and deploys a release", async () => {
    expect(await cli(["releases", "new", "web@2.0.0", "--app", "web"])).toEqual(
      {
        code: 0,
        out: ["Made release web@2.0.0 of web."],
        err: [],
      },
    );
    expect(db.select().from(appRelease).get()).toMatchObject({
      appId: web.id,
      version: "web@2.0.0",
      releasedAt: null,
    });
    expect(
      (await cli(["releases", "finalize", "web@2.0.0", "--app", "web"])).out,
    ).toEqual(["Finalized release web@2.0.0 of web."]);
    expect(db.select().from(appRelease).get()?.releasedAt).toEqual(
      expect.any(Number),
    );
    const deployed = await cli([
      "releases",
      "deploy",
      "web@2.0.0",
      "-e",
      "production",
      "--name",
      "deploy 7",
      "--app",
      "web",
    ]);
    expect(deployed).toEqual({
      code: 0,
      out: ["Recorded the deploy of web@2.0.0 to production."],
      err: [],
    });
    expect(
      db.select().from(deploy).where(eq(deploy.pageId, "p1")).all(),
    ).toMatchObject([{ version: "web@2.0.0", note: "production, deploy 7" }]);
  });

  it("takes the app from the config, by id too, and acts on every app without one", async () => {
    config({}, web.id);
    expect((await cli(["releases", "new", "v3"])).out).toEqual([
      "Made release v3 of web.",
    ]);
    rmSync(join(tmp, "statoss.config.mjs"));
    expect((await cli(["releases", "finalize", "v3"])).out).toEqual([
      "Finalized release v3.",
    ]);
    expect(db.select().from(appRelease).get()?.releasedAt).toEqual(
      expect.any(Number),
    );
    expect((await cli(["releases", "new", "v4"])).err).toEqual([
      'Name the app with --app, or in statoss.config.ts (app: "web").',
    ]);
    expect(
      (await cli(["releases", "finalize", "v9", "--app", "web"])).err,
    ).toEqual(["No release v9 for this key."]);
    expect((await cli(["releases", "deploy", "v3"])).err).toEqual([
      "Name the deploy's environment with --env.",
    ]);
  });
});

describe("statoss issues", () => {
  beforeEach(() => {
    const now = Date.now();
    applyGroups(
      db,
      [1, 2, 3].map((n) => ({
        app_num: web.num,
        hash: String(n),
        first: now - 2 * 60 * 60_000,
        last: now - n * 60_000,
        received: now - n * 60_000,
        count: 3,
        title: `Error ${n}`,
        culprit: `fn${n} (file.ts)`,
        level: "error",
        type: "error",
        platform: "node",
        environments: ["production"],
        release: "web@1.1.0",
        firstRelease: "web@1.1.0",
      })),
      now,
    );
  });

  it("lists, resolves many, reopens, comments on and reads issues", async () => {
    const listed = await cli(["issues", "list"]);
    expect(listed.code, listed.err.join("\n")).toBe(0);
    expect(listed.out.map((l) => l.split(/\s+/)[0])).toEqual([
      "WEB-1",
      "WEB-2",
      "WEB-3",
    ]);
    const resolved = await cli(["issues", "resolve", "WEB-1", "WEB-3"]);
    expect(resolved.code, resolved.err.join("\n")).toBe(0);
    expect(resolved.out.map((l) => l.split(/\s+/).slice(0, 2))).toEqual([
      ["WEB-1", "resolved"],
      ["WEB-3", "resolved"],
    ]);
    expect(
      db
        .select({ num: issue.num, status: issue.status })
        .from(issue)
        .all()
        .sort((a, b) => a.num - b.num),
    ).toEqual([
      { num: 1, status: "resolved" },
      { num: 2, status: "unresolved" },
      { num: 3, status: "resolved" },
    ]);
    expect(
      (await cli(["issues", "list", "--tab", "resolved", "--json"])).out.map(
        (l) => (JSON.parse(l) as { shortId: string }).shortId,
      ),
    ).toEqual(["WEB-1", "WEB-3"]);
    expect((await cli(["issues", "list", "--tab", "all"])).out).toHaveLength(3);
    expect(
      (await cli(["issues", "reopen", "WEB-3"])).out[0].split(/\s+/)[1],
    ).toBe("unresolved");
    const updated = await cli([
      "issues",
      "update",
      "WEB-2",
      "--priority",
      "low",
      "--next-release",
    ]);
    expect(updated.out[0].split(/\s+/).slice(0, 3)).toEqual([
      "WEB-2",
      "next-release",
      "low",
    ]);
    expect(
      await cli(["issues", "comment", "WEB-2", "Fixed", "in", "web@1.2.0."]),
    ).toEqual({ code: 0, out: ["Commented on WEB-2."], err: [] });
    expect(
      db
        .select({ kind: issueActivity.kind, body: issueActivity.body })
        .from(issueActivity)
        .all()
        .filter((a) => a.kind === "comment"),
    ).toEqual([{ kind: "comment", body: "Fixed in web@1.2.0." }]);
    const got = await cli(["issues", "get", "WEB-2"]);
    expect(got.code, got.err.join("\n")).toBe(0);
    expect(got.out[0]).toBe("WEB-2  Error 2");
    expect(got.out).toContain(
      "Status    next-release, priority low, resolves in the release after none yet",
    );
    // Activity is newest first.
    expect(got.out[got.out.indexOf("Activity") + 1]).toMatch(
      /Owner {2}comment: Fixed in web@1\.2\.0\.$/,
    );
  });

  it("changes nothing when one issue is missing, and refuses a read key", async () => {
    const missing = await cli(["issues", "resolve", "WEB-1", "WEB-9"]);
    expect(missing).toEqual({
      code: 1,
      out: [],
      err: ["No such issue for this key."],
    });
    key = makeKey("read");
    expect((await cli(["issues", "list"])).code).toBe(0);
    expect(await cli(["issues", "resolve", "WEB-1"])).toMatchObject({
      code: 1,
      err: [expect.stringMatching(/read/i)],
    });
    expect(
      db
        .select({ status: issue.status })
        .from(issue)
        .all()
        .map((i) => i.status),
    ).toEqual(["unresolved", "unresolved", "unresolved"]);
  });
});

describe("the CLI as a process", () => {
  it("runs from its source on Node, with a TypeScript config, over HTTP", async () => {
    const server = await serve(routed.fetch);
    try {
      writeFileSync(
        join(tmp, "statoss.config.ts"),
        `interface Config { app: string; schema: { categories: Record<string, object> } }
const config: Config = { app: "web", schema: { categories: { billing: {} } } };
export default config;
`,
      );
      const env = {
        PATH: process.env.PATH,
        STATOSS_URL: server.url,
        STATOSS_API_KEY: key,
      } as unknown as NodeJS.ProcessEnv;
      const run = (args: string[]) =>
        promisify(execFile)(process.execPath, [CLI, ...args], {
          cwd: tmp,
          env,
        }).then(
          (r) => ({ code: 0, ...r }),
          (e: { code: number; stdout: string; stderr: string }) => e,
        );
      expect(await run(["--version"])).toMatchObject({
        code: 0,
        stdout: `${JSON.parse(readFileSync(join(dirname(CLI), "../package.json"), "utf8")).version}\n`,
      });
      expect(await run(["schema", "--apply"])).toMatchObject({
        code: 2,
        stdout:
          'Plan for web: 1 change\n  added category billing\n    color "blue"\n',
        stderr:
          "Not applied: there is no terminal to ask on. Pass --yes to apply.\n",
      });
      expect(await run(["schema", "--apply", "--yes"])).toMatchObject({
        code: 0,
        stderr: "",
      });
      expect(current().categories.map((c) => c.key)).toEqual(["billing"]);
    } finally {
      await server.close();
    }
  });
});
