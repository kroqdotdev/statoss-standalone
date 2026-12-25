import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { GET as getInfo } from "@/app/api/0/route";
import { GET as getOrgRelease } from "@/app/api/0/organizations/[org]/releases/[version]/route";
import { GET as listProjectReleases } from "@/app/api/0/projects/[org]/[project]/releases/route";
import { GET as getProjectRelease } from "@/app/api/0/projects/[org]/[project]/releases/[version]/route";
import {
  appRelease,
  artifactBundle,
  deploy,
  issue,
  statusPage,
  user,
  type App,
} from "@/db/schema";
import { ApiError } from "./api";
import { createApiKey } from "./api-keys";
import { createApp } from "./apps";
import type { ChClient, ChParams } from "./clickhouse";
import {
  assemble,
  assembleInput,
  authInfo,
  callerApp,
  deployRelease,
  finalizeReleases,
  handleSentry,
  keepChunks,
  listReleases,
  releaseDetail,
  sentryCaller,
  sentryJson,
} from "./sentry-api";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 8, 12);
const bundle = readFileSync("src/lib/source-map-fixtures/bundle.zip");
const sha1 = (b: Buffer) => createHash("sha1").update(b).digest("hex");

let db: ReturnType<typeof testDb>["db"];
let web: App;
let secret = "";
let dir = "";

function fakeCh() {
  const inserts: { table: string; rows: Array<Record<string, unknown>> }[] = [];
  const ch: ChClient = {
    async query() {
      return [];
    },
    async insert(table, rows) {
      if (rows.length) inserts.push({ table, rows: rows as never });
    },
  };
  return { ch, inserts };
}

function request(key = secret) {
  return new Request("https://statoss.test/api/0/x/", {
    headers: { authorization: `Bearer ${key}` },
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "statoss-chunks-"));
  vi.stubEnv("DB_PATH", join(dir, "statoss.db"));
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  const made = createApp(db, "u1", { name: "Web", pageId: "p1" }, T);
  if ("error" in made) throw new Error(made.error);
  web = made.app;
  const key = createApiKey(
    db,
    { userId: "u1", name: "CI", access: "write", pageId: null },
    T,
  );
  if ("error" in key) throw new Error(key.error);
  secret = key.secret;
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("assembling a bundle", () => {
  it("asks for the missing chunks, then stores the maps by debug ID", async () => {
    const caller = sentryCaller(request(), true);
    const input = assembleInput({
      checksum: sha1(bundle),
      chunks: [sha1(bundle)],
      projects: ["web"],
      version: "web@1.4.0",
    });
    const { ch, inserts } = fakeCh();
    expect(await assemble(db, ch, caller, input, T)).toEqual({
      state: "not_found",
      missingChunks: [sha1(bundle)],
    });
    // sentry-cli sends each chunk gzipped, named by the sha1 of its bytes.
    expect(
      keepChunks("u1", [{ name: sha1(bundle), data: gzipSync(bundle) }], T),
    ).toBe(1);
    expect(await assemble(db, ch, caller, input, T)).toEqual({
      state: "ok",
      missingChunks: [],
    });
    expect(inserts).toHaveLength(1);
    expect(inserts[0].table).toBe("errors.source_files");
    expect(
      inserts[0].rows.map((r) => [r.app_num, r.debug_id, r.kind, r.name]),
    ).toEqual([
      [
        web.num,
        "bbb8bab9-824b-5f4e-af82-f7e6f537216e",
        "map",
        "~/app.min.js.map",
      ],
      [web.num, "bbb8bab9-824b-5f4e-af82-f7e6f537216e", "source", "0"],
    ]);
    expect(db.select().from(artifactBundle).all()).toMatchObject([
      { appId: web.id, maps: 1, release: "web@1.4.0", size: bundle.length },
    ]);
    // The release the upload named is there, and asking again stores nothing new.
    expect(db.select().from(appRelease).get()?.version).toBe("web@1.4.0");
    expect(await assemble(db, ch, caller, input, T)).toMatchObject({
      state: "ok",
    });
    expect(inserts).toHaveLength(1);
  });

  it("refuses a chunk whose name is not its sha1, and a bundle that does not match", async () => {
    expect(() =>
      keepChunks("u1", [{ name: "a".repeat(40), data: bundle }], T),
    ).toThrow(ApiError);
    keepChunks("u1", [{ name: sha1(bundle), data: bundle }], T);
    const caller = sentryCaller(request(), true);
    const { ch } = fakeCh();
    expect(
      await assemble(
        db,
        ch,
        caller,
        assembleInput({
          checksum: "b".repeat(40),
          chunks: [sha1(bundle)],
          projects: ["web"],
        }),
        T,
      ),
    ).toMatchObject({ state: "error" });
  });

  it("keeps each team's chunks apart", async () => {
    keepChunks("u1", [{ name: sha1(bundle), data: bundle }], T);
    // Another team, with an app of the same slug and its own key.
    db.insert(user)
      .values({ id: "u2", name: "Two", email: "two@example.com" })
      .run();
    const theirs = createApp(db, "u2", { name: "Web" }, T);
    if ("error" in theirs) throw new Error(theirs.error);
    const key = createApiKey(
      db,
      { userId: "u2", name: "CI", access: "write", pageId: null },
      T,
    );
    if ("error" in key) throw new Error(key.error);
    const { ch } = fakeCh();
    expect(
      await assemble(
        db,
        ch,
        sentryCaller(request(key.secret), true),
        assembleInput({
          checksum: sha1(bundle),
          chunks: [sha1(bundle)],
          projects: ["web"],
        }),
        T,
      ),
    ).toEqual({ state: "not_found", missingChunks: [sha1(bundle)] });
  });
});

describe("keys", () => {
  it("needs write access, and a page key reaches only that page's apps", () => {
    const read = createApiKey(
      db,
      { userId: "u1", name: "Read", access: "read", pageId: null },
      T,
    );
    if ("error" in read) throw new Error(read.error);
    expect(() => sentryCaller(request(read.secret), true)).toThrow(
      "This key can only read.",
    );
    db.insert(statusPage)
      .values({ id: "p9", userId: "u1", name: "Other", slug: "other" })
      .run();
    const paged = createApiKey(
      db,
      { userId: "u1", name: "Page", access: "write", pageId: "p9" },
      T,
    );
    if ("error" in paged) throw new Error(paged.error);
    const caller = sentryCaller(request(paged.secret), true);
    expect(() => callerApp(db, caller, "web")).toThrow(
      "No app with the slug web for this key.",
    );
  });

  it("carries an ApiError's headers into Sentry's answer, a 429's Retry-After and a 401's challenge", async () => {
    const limited = await handleSentry(() => {
      throw new ApiError(429, "Slow down.", "rate_limited", {
        "retry-after": "7",
      });
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("7");
    expect(limited.headers.get("cache-control")).toBe("no-store");
    expect(await limited.json()).toEqual({ detail: "Slow down." });

    const refused = await handleSentry(() => {
      sentryCaller(request("sk_not-a-real-key"), false);
      return sentryJson({});
    });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toMatch(/^Bearer/);
    expect(refused.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
    // Without a header at all, the challenge is still sent.
    const none = await handleSentry(() => {
      sentryCaller(new Request("https://statoss.test/api/0/x/"), false);
      return sentryJson({});
    });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/^Bearer/);
  });
});

describe("releases and deploys", () => {
  it("finalizes a release and marks its deploy on the app's page", () => {
    const caller = sentryCaller(request(), true);
    expect(() => finalizeReleases(db, caller, "web@1.4.0", {}, T)).toThrow(
      "No release web@1.4.0 for this key.",
    );
    db.insert(appRelease)
      .values({ id: "r1", appId: web.id, version: "web@1.4.0", createdAt: T })
      .run();
    expect(
      finalizeReleases(
        db,
        caller,
        "web@1.4.0",
        { dateReleased: new Date(T - 1000).toISOString() },
        T,
      ),
    ).toMatchObject({ version: "web@1.4.0", projects: [{ slug: "web" }] });
    expect(
      db.select().from(appRelease).where(eq(appRelease.id, "r1")).get()
        ?.releasedAt,
    ).toBe(T - 1000);
    expect(() => deployRelease(db, caller, "web@1.4.0", {}, T)).toThrow(
      "Name the deploy's environment with -e.",
    );
    expect(
      deployRelease(
        db,
        caller,
        "web@1.4.0",
        { environment: "production", name: "deploy 7" },
        T,
      ),
    ).toMatchObject({ environment: "production", name: "deploy 7" });
    expect(db.select().from(deploy).all()).toMatchObject([
      {
        pageId: "p1",
        version: "web@1.4.0",
        note: "production, deploy 7",
        ts: T,
      },
    ]);
  });
});

/** A route handler's second argument: the path's segments. */
const segments = (params: Record<string, string>) =>
  ({ params: Promise.resolve(params) }) as never;

function readRequest(key = secret) {
  return new Request("https://statoss.test/api/0/x/", {
    method: "GET",
    headers: { authorization: `Bearer ${key}` },
  });
}

describe("what sentry-cli reads", () => {
  function seed() {
    const other = createApp(db, "u1", { name: "Api", pageId: "p1" }, T);
    if ("error" in other) throw new Error(other.error);
    db.insert(appRelease)
      .values([
        { id: "r1", appId: web.id, version: "web@1.0.0", createdAt: T },
        {
          id: "r2",
          appId: web.id,
          version: "web@1.1.0",
          createdAt: T + 1000,
          firstSeen: T + 1000,
          lastSeen: T + 2000,
          releasedAt: T + 3000,
        },
        { id: "r3", appId: other.app.id, version: "web@1.1.0", createdAt: T },
      ])
      .run();
    db.insert(issue)
      .values(
        [1, 2].map((num) => ({
          id: `is${num}`,
          appId: web.id,
          num,
          title: "boom",
          firstRelease: "web@1.1.0",
          firstSeen: T,
          lastSeen: T,
          createdAt: T,
        })),
      )
      .run();
    return other.app;
  }

  it("answers info with the key's scopes and no user", async () => {
    const write = sentryCaller(request(), false);
    expect(authInfo(write)).toEqual({
      version: "0",
      auth: { scopes: ["org:read", "project:read", "project:releases"] },
    });
    const read = createApiKey(
      db,
      { userId: "u1", name: "Read", access: "read", pageId: null },
      T,
    );
    if ("error" in read) throw new Error(read.error);
    const res = await getInfo(readRequest(read.secret));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      version: "0",
      auth: { scopes: ["org:read", "project:read"] },
    });
    // Signed in like the other routes: no key, no answer.
    expect(
      (await getInfo(new Request("https://statoss.test/api/0/"))).status,
    ).toBe(401);
  });

  it("lists an app's releases newest first, with the issues each brought", async () => {
    seed();
    const caller = sentryCaller(request(), false);
    expect(listReleases(db, caller, "web")).toMatchObject([
      {
        version: "web@1.1.0",
        newGroups: 2,
        dateReleased: new Date(T + 3000).toISOString(),
        projects: [{ slug: "web", name: "Web" }],
      },
      { version: "web@1.0.0", newGroups: 0, dateReleased: null },
    ]);
    expect(() => listReleases(db, caller, "nope")).toThrow(
      "No app with the slug nope for this key.",
    );
    const res = await listProjectReleases(
      readRequest(),
      segments({ org: "acme", project: "web" }),
    );
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { version: string }[]).map((r) => r.version),
    ).toEqual(["web@1.1.0", "web@1.0.0"]);
    const missing = await listProjectReleases(
      readRequest(),
      segments({ org: "acme", project: "nope" }),
    );
    expect(missing.status).toBe(404);
  });

  it("holds a list to the newest 100", () => {
    db.insert(appRelease)
      .values(
        Array.from({ length: 120 }, (_, i) => ({
          id: `r${i}`,
          appId: web.id,
          version: `v${i}`,
          createdAt: T + i,
        })),
      )
      .run();
    const list = listReleases(db, sentryCaller(request(), false), "web");
    expect(list).toHaveLength(100);
    expect(list[0].version).toBe("v119");
    expect(list[99].version).toBe("v20");
  });

  it("answers one release, of the named app or of every app that has it", async () => {
    seed();
    const caller = sentryCaller(request(), false);
    expect(releaseDetail(db, caller, "web@1.1.0", ["web"])).toMatchObject({
      version: "web@1.1.0",
      newGroups: 2,
      projects: [{ slug: "web" }],
    });
    const both = releaseDetail(db, caller, "web@1.1.0");
    expect(both.projects.map((p) => p.slug).sort()).toEqual(["api", "web"]);
    expect(both.newGroups).toBe(2);
    expect(() => releaseDetail(db, caller, "web@9.9.9")).toThrow(
      "No release web@9.9.9 for this key.",
    );
    expect(() => releaseDetail(db, caller, "web@1.0.0", ["api"])).toThrow(
      "No release web@1.0.0 for this key.",
    );

    const project = await getProjectRelease(
      readRequest(),
      segments({ org: "acme", project: "web", version: "web%401.1.0" }),
    );
    expect(project.status).toBe(200);
    expect(await project.json()).toMatchObject({
      version: "web@1.1.0",
      projects: [{ slug: "web" }],
    });
    const org = await getOrgRelease(
      readRequest(),
      segments({ org: "acme", version: "web%401.0.0" }),
    );
    expect(org.status).toBe(200);
    expect(await org.json()).toMatchObject({ version: "web@1.0.0" });
    const gone = await getOrgRelease(
      readRequest(),
      segments({ org: "acme", version: "nope" }),
    );
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({
      detail: "No release nope for this key.",
    });
  });
});

describe("teams apart", () => {
  it("keeps each team's releases apart", async () => {
    db.insert(user)
      .values({ id: "u2", name: "Two", email: "two@example.com" })
      .run();
    const theirs = createApp(db, "u2", { name: "Web" }, T);
    if ("error" in theirs) throw new Error(theirs.error);
    const key = createApiKey(
      db,
      { userId: "u2", name: "CI", access: "write", pageId: null },
      T,
    );
    if ("error" in key) throw new Error(key.error);
    // u1's release of a version; u2 has the same app slug but no release.
    db.insert(appRelease)
      .values({ id: "r1", appId: web.id, version: "web@1.4.0", createdAt: T })
      .run();
    const caller = sentryCaller(request(key.secret), true);
    const missing = "No release web@1.4.0 for this key.";
    expect(() => finalizeReleases(db, caller, "web@1.4.0", {}, T)).toThrow(
      missing,
    );
    expect(() =>
      finalizeReleases(db, caller, "web@1.4.0", {}, T, ["web"]),
    ).toThrow(missing);
    expect(() =>
      deployRelease(db, caller, "web@1.4.0", { environment: "production" }, T),
    ).toThrow(missing);
    expect(
      db.select().from(appRelease).where(eq(appRelease.id, "r1")).get()
        ?.releasedAt,
    ).toBeNull();
    expect(db.select().from(deploy).all()).toEqual([]);

    // The reads show u2 nothing of u1's release either, under the same slug.
    const read = sentryCaller(request(key.secret), false);
    expect(listReleases(db, read, "web")).toEqual([]);
    expect(() => releaseDetail(db, read, "web@1.4.0")).toThrow(missing);
    expect(() => releaseDetail(db, read, "web@1.4.0", ["web"])).toThrow(
      missing,
    );
    const mine = readRequest(key.secret);
    const list = await listProjectReleases(
      mine,
      segments({ org: "acme", project: "web" }),
    );
    expect(await list.json()).toEqual([]);
    for (const res of [
      await getProjectRelease(
        mine,
        segments({ org: "acme", project: "web", version: "web@1.4.0" }),
      ),
      await getOrgRelease(
        mine,
        segments({ org: "acme", version: "web@1.4.0" }),
      ),
    ]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ detail: missing });
    }
    // And u1's own key still reads it.
    const own = await getOrgRelease(
      readRequest(),
      segments({ org: "acme", version: "web@1.4.0" }),
    );
    expect(own.status).toBe(200);
  });
});

describe("bounds", () => {
  it("refuses chunks past what a team may have waiting", async () => {
    const { chunkDir, TEAM_CHUNKS_MAX } = await import("./sentry-api");
    const { mkdirSync, truncateSync, writeFileSync } = await import("node:fs");
    mkdirSync(chunkDir("u1"), { recursive: true });
    // A sparse file stands in for chunks already waiting.
    const waiting = join(chunkDir("u1"), "f".repeat(40));
    writeFileSync(waiting, "");
    truncateSync(waiting, TEAM_CHUNKS_MAX - 10);
    expect(() =>
      keepChunks("u1", [{ name: sha1(bundle), data: bundle }], Date.now()),
    ).toThrow(/chunks waiting/);
  });

  it("refuses chunks past what every team together may have waiting", async () => {
    const { chunkDir, CHUNKS_MAX, TEAM_CHUNKS_MAX } =
      await import("./sentry-api");
    const { mkdirSync, truncateSync, writeFileSync } = await import("node:fs");
    expect(CHUNKS_MAX).toBe(5 * 1024 * 1024 * 1024);
    // Sparse files stand in for the chunks of teams that are each under
    // their own limit and together 10 bytes short of the global one.
    const share = TEAM_CHUNKS_MAX - 10;
    let rest = CHUNKS_MAX - 10;
    for (let n = 1; rest > 0; n++) {
      mkdirSync(chunkDir(`t${n}`), { recursive: true });
      const file = join(chunkDir(`t${n}`), "e".repeat(40));
      writeFileSync(file, "");
      truncateSync(file, Math.min(rest, share));
      rest -= share;
    }
    let error: unknown;
    try {
      keepChunks("u1", [{ name: sha1(bundle), data: bundle }], Date.now());
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(429);
    expect((error as ApiError).message).toMatch(/Uploads are waiting/);
    // Nothing of u1's was kept.
    expect(() => readdirSync(chunkDir("u1"))).not.toThrow();
    expect(readdirSync(chunkDir("u1"))).toEqual([]);
  });

  it("refuses a bundle with a map that unpacks past the per-map limit, before reading it", async () => {
    const { MAP_UNPACKED_MAX } = await import("./source-maps");
    // The directory says the map unpacks to a byte past the limit.
    const big = Buffer.from(bundle);
    let patched = false;
    for (let i = 0; i + 46 < big.length && !patched; i++) {
      if (big.readUInt32LE(i) !== 0x02014b50) continue;
      const nameLen = big.readUInt16LE(i + 28);
      if (big.toString("utf8", i + 46, i + 46 + nameLen).endsWith(".map")) {
        big.writeUInt32LE(MAP_UNPACKED_MAX + 1, i + 24);
        patched = true;
      }
    }
    expect(patched).toBe(true);
    keepChunks("u1", [{ name: sha1(big), data: big }], T);
    const { ch, inserts } = fakeCh();
    expect(
      await assemble(
        db,
        ch,
        sentryCaller(request(), true),
        assembleInput({
          checksum: sha1(big),
          chunks: [sha1(big)],
          projects: ["web"],
        }),
        T,
      ),
    ).toMatchObject({
      state: "error",
      detail: /unpacks to 64\.0 MB; a map may unpack to 64 MB/,
    });
    expect(inserts).toEqual([]);
  });

  it("refuses a bundle past what a team may have stored over all its apps", async () => {
    const { TEAM_SOURCE_FILES_MAX } = await import("./sentry-api");
    const other = createApp(db, "u1", { name: "Api", pageId: "p1" }, T);
    if ("error" in other) throw new Error(other.error);
    expect(TEAM_SOURCE_FILES_MAX).toBe(1024 * 1024 * 1024);
    keepChunks("u1", [{ name: sha1(bundle), data: bundle }], T);
    const input = assembleInput({
      checksum: sha1(bundle),
      chunks: [sha1(bundle)],
      projects: ["web"],
    });
    const asked: { sql: string; params: ChParams }[] = [];
    const written: unknown[] = [];
    let stored = TEAM_SOURCE_FILES_MAX - 100;
    const ch: ChClient = {
      async query<R>(sql: string, params: ChParams = {}) {
        asked.push({ sql, params });
        return [{ b: String(stored) }] as R[];
      },
      async insert(_table, rows) {
        written.push(...rows);
      },
    };
    // The team's maps over its apps, and the 552 bytes this bundle's map unpacks to.
    expect(
      await assemble(db, ch, sentryCaller(request(), true), input, T),
    ).toMatchObject({
      state: "error",
      detail: /A team may store 1024 MB of source maps\. This team has 1024 MB/,
    });
    expect(written).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0].sql).toContain("FROM errors.source_files");
    expect((asked[0].params.apps as number[]).sort()).toEqual(
      [web.num, other.app.num].sort(),
    );
    // With room for it, the bundle is stored.
    stored = TEAM_SOURCE_FILES_MAX - 100_000;
    expect(
      await assemble(db, ch, sentryCaller(request(), true), input, T),
    ).toMatchObject({ state: "ok" });
    expect(written).not.toEqual([]);
  });

  it("refuses a bundle past what a team may upload in a day", async () => {
    const { TEAM_BYTES_PER_DAY } = await import("./sentry-api");
    db.insert(artifactBundle)
      .values({
        id: "b0",
        appId: web.id,
        checksum: "c".repeat(40),
        maps: 1,
        debugIds: "[]",
        size: TEAM_BYTES_PER_DAY,
        createdAt: T - 1000,
      })
      .run();
    keepChunks("u1", [{ name: sha1(bundle), data: bundle }], T);
    const { ch, inserts } = fakeCh();
    expect(
      await assemble(
        db,
        ch,
        sentryCaller(request(), true),
        assembleInput({
          checksum: sha1(bundle),
          chunks: [sha1(bundle)],
          projects: ["web"],
        }),
        T,
      ),
    ).toMatchObject({ state: "error", detail: /a day/ });
    expect(inserts).toEqual([]);
  });

  it("finalizes and deploys only the apps a body names", () => {
    const other = createApp(db, "u1", { name: "Api", pageId: "p1" }, T);
    if ("error" in other) throw new Error(other.error);
    for (const [id, appId] of [
      ["r1", web.id],
      ["r2", other.app.id],
    ])
      db.insert(appRelease)
        .values({ id, appId, version: "v9", createdAt: T })
        .run();
    const caller = sentryCaller(request(), true);
    finalizeReleases(db, caller, "v9", { projects: ["api"] }, T);
    expect(
      db
        .select({ id: appRelease.id, at: appRelease.releasedAt })
        .from(appRelease)
        .orderBy(appRelease.id)
        .all(),
    ).toEqual([
      { id: "r1", at: null },
      { id: "r2", at: T },
    ]);
    // Both apps show on one page: one marker.
    deployRelease(db, caller, "v9", { environment: "production" }, T);
    expect(db.select().from(deploy).all()).toHaveLength(1);
  });
});
