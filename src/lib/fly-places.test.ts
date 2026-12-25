import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "@/db";
import {
  FLY_MARK,
  FLY_SERVER,
  freeName,
  serverMark,
  startFlyProber,
  stopFlyProber,
  type FlyDeps,
} from "./fly-places";
import {
  addStartedProber,
  resetProberRows,
  storedProber,
} from "./prober-registry";
import { regionOf } from "./regions";
import { useTestPlaces } from "./test-places";

/*
 * Every call goes to a stub of Fly.io's Machines API, never the real one:
 * it keeps the apps and machines it was told about and records each call.
 */

type Call = { method: string; path: string; body: unknown };

function fakeFly(start: {
  apps?: string[];
  machines?: Array<{
    id: string;
    region: string;
    state?: string;
    metadata?: Record<string, string>;
  }>;
  fail?: (method: string, path: string) => number | null;
}) {
  const apps = new Set(start.apps ?? []);
  const machines = new Map(
    (start.machines ?? []).map((m) => [
      m.id,
      {
        id: m.id,
        region: m.region,
        state: m.state ?? "started",
        config: { metadata: m.metadata ?? {} },
      },
    ]),
  );
  const calls: Call[] = [];
  let made = 0;
  const reply = (status: number, body?: unknown) =>
    new Response(body === undefined ? "" : JSON.stringify(body), { status });
  const fetch = (async (
    input: string | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/v1/, "") + url.search;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    expect(url.origin).toBe("https://api.machines.dev");
    expect((init?.headers as Record<string, string>).authorization).toBe(
      "Bearer fly-token",
    );
    const failing = start.fail?.(method, path);
    if (failing) return reply(failing, { error: "no room" });
    const app = url.pathname.match(/^\/v1\/apps\/([^/]+)/)?.[1];
    if (method === "POST" && url.pathname === "/v1/apps") {
      apps.add((body as { app_name: string }).app_name);
      return reply(201, {});
    }
    if (!app || !apps.has(app)) return reply(404, { error: "not found" });
    const id = url.pathname.match(/\/machines\/([^/]+)$/)?.[1];
    if (method === "GET" && !url.pathname.includes("/machines"))
      return reply(200, { name: app });
    if (method === "POST" && url.pathname.endsWith("/machines")) {
      const b = body as {
        region: string;
        config: { metadata: Record<string, string> };
      };
      const machine = {
        id: `m${++made}`,
        region: b.region,
        state: "created",
        config: { metadata: b.config.metadata },
      };
      machines.set(machine.id, machine);
      return reply(200, machine);
    }
    const machine = id ? machines.get(id) : undefined;
    if (!machine) return reply(404, { error: "machine not found" });
    if (method === "GET") return reply(200, machine);
    if (method === "DELETE") {
      machines.delete(machine.id);
      return reply(200, { ok: true });
    }
    return reply(405);
  }) as typeof globalThis.fetch;
  return { fetch, calls, apps, machines };
}

function deps(fly: ReturnType<typeof fakeFly>): FlyDeps {
  return {
    fetch: fly.fetch,
    token: "fly-token",
    app: "my-probers",
    org: "personal",
    image: "ghcr.io/kroqdotdev/statoss-prober:latest",
    appUrl: "https://status.example.com",
    secret: "the-secret",
  };
}

let db: ReturnType<typeof openDb>["db"];
const T = Date.UTC(2026, 11, 25, 12);

beforeEach(() => {
  db = openDb(":memory:").db;
  resetProberRows();
  useTestPlaces();
});

describe("starting a prober on Fly.io", () => {
  it("starts none that could not reach this server", async () => {
    for (const appUrl of [
      "http://localhost:3000",
      "http://192.168.1.5:3000",
      "http://[::1]:3000",
      "http://nas.local",
    ]) {
      const fly = fakeFly({});
      const refused = await startFlyProber(
        db,
        "ams",
        { ...deps(fly), appUrl },
        T,
      );
      expect(refused, appUrl).toMatchObject({ ok: false });
      expect(fly.calls).toEqual([]);
    }
  });

  it("makes the app when it is missing, then the smallest machine, and stores it", async () => {
    const fly = fakeFly({});
    const started = await startFlyProber(db, "ams", deps(fly), T);
    expect(started).toEqual({
      ok: true,
      value: { name: "ams", machineId: "m1" },
    });
    expect(fly.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /apps/my-probers",
      "POST /apps",
      "POST /apps/my-probers/machines",
    ]);
    expect(fly.calls[1].body).toEqual({
      app_name: "my-probers",
      org_slug: "personal",
    });
    expect(fly.calls[2].body).toMatchObject({
      region: "ams",
      config: {
        image: "ghcr.io/kroqdotdev/statoss-prober:latest",
        env: {
          STATOSS_URL: "https://status.example.com",
          PROBER_SECRET: "the-secret",
          PROBER_NAME: "ams",
        },
        guest: { cpu_kind: "shared", cpus: 1, memory_mb: 256 },
        restart: { policy: "always" },
        metadata: {
          [FLY_MARK]: "ams",
          [FLY_SERVER]: serverMark("the-secret"),
        },
      },
    });
    // The mark says which server, never the secret itself.
    expect(
      JSON.stringify(
        (fly.calls[2].body as { config: { metadata: unknown } }).config
          .metadata,
      ),
    ).not.toContain("the-secret");
    expect(storedProber(db, "ams")).toMatchObject({
      source: "fly",
      flyMachineId: "m1",
      region: "europe",
      lastSeenAt: null,
    });
    expect(regionOf("ams")).toBe("europe");
  });

  it("uses the app that is there, and a second name in a region taken", async () => {
    const fly = fakeFly({ apps: ["my-probers"] });
    await startFlyProber(db, "ams", deps(fly), T);
    const second = await startFlyProber(db, "ams", deps(fly), T);
    expect(second).toEqual({
      ok: true,
      value: { name: "ams-2", machineId: "m2" },
    });
    expect(fly.calls.filter((c) => c.path === "/apps")).toHaveLength(0);
    expect(storedProber(db, "ams-2")?.label).toBe("Amsterdam, Netherlands");
  });

  it("refuses a region Fly.io does not have, before any call", async () => {
    const fly = fakeFly({});
    expect(await startFlyProber(db, "xyz", deps(fly), T)).toEqual({
      ok: false,
      error: "Pick a region from the list.",
    });
    expect(fly.calls).toHaveLength(0);
  });

  it("says what Fly.io said when it refuses, and stores nothing", async () => {
    const fly = fakeFly({
      apps: ["my-probers"],
      fail: (method, path) =>
        method === "POST" && path.endsWith("/machines") ? 422 : null,
    });
    expect(await startFlyProber(db, "fra", deps(fly), T)).toEqual({
      ok: false,
      error: "Fly.io said 422: no room",
    });
    expect(storedProber(db, "fra")).toBeUndefined();
  });
});

describe("stopping a prober on Fly.io", () => {
  it("destroys the machine it started and forgets the prober", async () => {
    const fly = fakeFly({});
    await startFlyProber(db, "sin", deps(fly), T);
    expect(await stopFlyProber(db, "sin", deps(fly))).toEqual({
      ok: true,
      value: null,
    });
    expect(fly.calls.at(-1)).toMatchObject({
      method: "DELETE",
      path: "/apps/my-probers/machines/m1?force=true",
    });
    expect(fly.machines.size).toBe(0);
    expect(storedProber(db, "sin")).toBeUndefined();
  });

  it("leaves a machine without this server's mark alone", async () => {
    const fly = fakeFly({
      apps: ["my-probers"],
      machines: [
        { id: "theirs", region: "lhr", metadata: { [FLY_MARK]: "lhr" } },
      ],
    });
    addStartedProber(
      db,
      {
        name: "lhr",
        region: "europe",
        label: null,
        source: "fly",
        flyMachineId: "theirs",
      },
      T,
    );
    const stopped = await stopFlyProber(db, "lhr", deps(fly));
    expect(stopped.ok).toBe(false);
    expect(fly.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(fly.machines.has("theirs")).toBe(true);
    expect(storedProber(db, "lhr")).toBeDefined();
  });

  it("forgets a prober whose machine is gone already", async () => {
    const fly = fakeFly({ apps: ["my-probers"] });
    addStartedProber(
      db,
      {
        name: "nrt",
        region: "asia",
        label: null,
        source: "fly",
        flyMachineId: "gone",
      },
      T,
    );
    expect((await stopFlyProber(db, "nrt", deps(fly))).ok).toBe(true);
    expect(fly.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(storedProber(db, "nrt")).toBeUndefined();
  });

  it("touches no prober it did not start", async () => {
    const fly = fakeFly({});
    expect(await stopFlyProber(db, "oslo", deps(fly))).toEqual({
      ok: false,
      error: "This prober was not started from here.",
    });
    expect(fly.calls).toHaveLength(0);
  });
});

describe("names", () => {
  it("takes the region code, then the next number free", () => {
    expect(freeName("ams", new Set())).toBe("ams");
    expect(freeName("ams", new Set(["ams", "ams-2"]))).toBe("ams-3");
  });
});
