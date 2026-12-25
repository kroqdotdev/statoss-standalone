import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXTERNAL_GROUP_BY_BYTES,
  GROUPED,
  QUERY_TIMEOUT_MS,
  READ_MEMORY,
  READ_SECONDS,
  READ_SETTINGS,
  clickhouse,
  encodeParam,
  isRead,
  setClickHouseForTests,
} from "./clickhouse";

describe("encodeParam", () => {
  it("escapes text the way ClickHouse reads a parameter", () => {
    expect(encodeParam("C:\\Users")).toBe("C:\\\\Users");
    expect(encodeParam("a\tb\nc\rd")).toBe("a\\tb\\nc\\rd");
    expect(encodeParam("it's")).toBe("it's");
  });

  it("writes arrays as quoted literals and other values as they are", () => {
    expect(encodeParam(["a'b", "c\\d"])).toBe("['a\\'b','c\\\\d']");
    expect(encodeParam([BigInt(1), BigInt(2)])).toBe("[1,2]");
    expect(encodeParam(true)).toBe("1");
    expect(encodeParam(42)).toBe("42");
  });
});

describe("the limits every read carries", () => {
  let calls: { url: URL; body: string; signal?: AbortSignal | null }[];

  beforeEach(() => {
    calls = [];
    vi.stubEnv("CLICKHOUSE_URL", "http://ch.test:8123");
    setClickHouseForTests(undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({
          url: new URL(url),
          body: String(init.body),
          signal: init.signal,
        });
        return new Response('{"n":"1"}\n', { status: 200 });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    setClickHouseForTests(undefined);
  });

  it("stops a read on the server at 8 seconds and 1 GB, refuses it a write, and drops it when the client goes", async () => {
    expect(READ_SECONDS).toBe(8);
    expect(READ_MEMORY).toBe(1_000_000_000);
    await clickhouse()!.query("SELECT 1");
    const p = calls[0].url.searchParams;
    expect(p.get("max_execution_time")).toBe("8");
    expect(p.get("max_memory_usage")).toBe("1000000000");
    expect(p.get("readonly")).toBe("2");
    expect(p.get("cancel_http_readonly_queries_on_client_close")).toBe("1");
    // The server gives up before the client does.
    expect(READ_SECONDS * 1000).toBeLessThan(QUERY_TIMEOUT_MS);
  });

  it("sends them with every kind of read, and with none of a statement that writes", async () => {
    const ch = clickhouse()!;
    for (const sql of [
      "SELECT 1",
      "  select 1",
      "WITH 1 AS x SELECT x",
      "-- a comment\nSELECT 1",
      "/* one */ /* two */ SELECT 1",
      "SHOW TABLES",
      "DESCRIBE TABLE errors.events",
      "EXISTS TABLE errors.events",
    ]) {
      calls.length = 0;
      await ch.query(sql);
      expect(calls[0].url.searchParams.get("readonly"), sql).toBe("2");
    }
    for (const sql of [
      "CREATE TABLE IF NOT EXISTS errors.t (a UInt8) ENGINE = Memory",
      "ALTER TABLE errors.events ADD COLUMN IF NOT EXISTS x UInt8",
      "TRUNCATE TABLE errors.events",
      "DELETE FROM errors.events WHERE app_num = 1",
      "INSERT INTO errors.events VALUES (1)",
    ]) {
      calls.length = 0;
      await ch.query(sql);
      for (const k of Object.keys(READ_SETTINGS))
        expect(calls[0].url.searchParams.has(k), `${k} for ${sql}`).toBe(false);
    }
    expect(isRead("SELECTION")).toBe(false);
    expect(isRead("")).toBe(false);
  });

  it("gives an insert none of them, so it can write", async () => {
    await clickhouse()!.insert("errors.events", [{ app_num: 1 }]);
    const p = calls[0].url.searchParams;
    expect(p.get("query")).toBe("INSERT INTO errors.events FORMAT JSONEachRow");
    for (const k of Object.keys(READ_SETTINGS)) expect(p.has(k)).toBe(false);
  });

  it("lets a call change them, and bind values beside them", async () => {
    await clickhouse()!.query(
      "SELECT {x:UInt8}",
      { x: 3 },
      { settings: { max_execution_time: 30, log_comment: "mine" } },
    );
    const p = calls[0].url.searchParams;
    expect(p.get("max_execution_time")).toBe("30");
    expect(p.get("log_comment")).toBe("mine");
    expect(p.get("max_memory_usage")).toBe("1000000000");
    expect(p.get("param_x")).toBe("3");
  });

  it("lets a grouped read spill to disk past 500 MB", async () => {
    expect(EXTERNAL_GROUP_BY_BYTES).toBe(500_000_000);
    await clickhouse()!.query("SELECT 1", {}, GROUPED);
    const p = calls[0].url.searchParams;
    expect(p.get("max_bytes_before_external_group_by")).toBe("500000000");
    expect(p.get("readonly")).toBe("2");
  });

  it("gives up waiting when it is told to", async () => {
    // An answer that never comes, until the request is aborted.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason),
            );
          }),
      ),
    );
    const t0 = Date.now();
    await expect(
      clickhouse()!.query("SELECT 1", {}, { timeoutMs: 30 }),
    ).rejects.toBeDefined();
    expect(Date.now() - t0).toBeLessThan(QUERY_TIMEOUT_MS / 2);
  });
});
