import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClickHouse, type Store } from "./clickhouse.ts";
import { Keys } from "./keys.ts";

/**
 * The key snapshot against a real ClickHouse with schema.sql
 * applied: rows without the columns that protect a browser key
 * (allowed_origins, app_quota_share) read as any website and a full share,
 * and rows with them come through intake's own read. Everything lives in a database of its own
 * (schema.sql with `errors.` renamed), dropped afterwards. Skipped unless
 * CLICKHOUSE_TEST_URL is set:
 *
 *   CLICKHOUSE_TEST_URL=http://localhost:18125 pnpm vitest run keys.live
 */

const url = process.env.CLICKHOUSE_TEST_URL;
const DB = `keys_live_${randomBytes(4).toString("hex")}`;
const ours = (sql: string) =>
  sql
    .replace(/\berrors\./g, `${DB}.`)
    .replace(/DATABASE IF NOT EXISTS errors\b/, `DATABASE IF NOT EXISTS ${DB}`);
const statements = readFileSync(
  new URL("./schema.sql", import.meta.url),
  "utf8",
)
  .replace(/--.*$/gm, "")
  .split(";")
  .map((s) => s.trim())
  .filter(Boolean);

const NODE_KEY = "0123456789abcdef0123456789abcdef";
const PYTHON_KEY = "fedcba9876543210fedcba9876543210";

describe.skipIf(!url)("the key snapshot, in ClickHouse", () => {
  let admin: ClickHouse;
  /** Intake's reads, aimed at the test database. */
  let store: Store;
  let snapshot = 1_000;

  const apply = async () => {
    for (const statement of statements) await admin.text(ours(statement));
  };

  /** A snapshot of rows, as the app writes one: the rows, then its own row. */
  async function push(rows: Record<string, unknown>[]): Promise<string> {
    snapshot++;
    await admin.insert(
      `${DB}.app_keys`,
      rows.map((r) => JSON.stringify({ snapshot, ...r })),
    );
    await admin.insert(`${DB}.app_keys_snapshots`, [
      JSON.stringify({ snapshot, rows: rows.length }),
    ]);
    return String(snapshot);
  }

  const old = (key: string, app: number) => ({
    key,
    app_num: app,
    app_id: `app_${app}`,
    team_id: "team_a",
    monthly_quota: 500_000,
    retention_days: 90,
    rate_per_minute: 1_200,
    logs_on: 1,
    logs_daily_bytes: 1024 ** 3,
    logs_retention_days: 14,
  });

  const columns = async () =>
    (
      await admin.select(
        `SELECT name FROM system.columns WHERE database = '${DB}' AND table = 'app_keys' FORMAT JSONEachRow`,
      )
    ).map((r) => String(r.name));

  beforeAll(async () => {
    admin = new ClickHouse({ url: url!, user: "default", password: "" });
    store = {
      select: (sql, params) => admin.select(ours(sql), params),
      insert: (table, lines, token) => admin.insert(ours(table), lines, token),
    };
    await apply();
  });

  afterAll(async () => {
    if (admin) await admin.text(`DROP DATABASE IF EXISTS ${DB} SYNC`);
  });

  it("has the columns, and applying the schema again changes nothing", async () => {
    expect(await columns()).toEqual(
      expect.arrayContaining(["allowed_origins", "app_quota_share"]),
    );
    await apply();
    await apply();
    const names = await columns();
    expect(names.filter((n) => n === "allowed_origins")).toHaveLength(1);
    expect(names.filter((n) => n === "app_quota_share")).toHaveLength(1);
  });

  it("reads a row without the settings as any website and a full share", async () => {
    const snap = await push([old(NODE_KEY, 7)]);
    const row = (
      await admin.select(
        `SELECT allowed_origins, app_quota_share FROM ${DB}.app_keys WHERE snapshot = ${snap} FORMAT JSONEachRow`,
      )
    )[0];
    expect(row).toEqual({ allowed_origins: [], app_quota_share: 100 });
    const keys = new Keys();
    await keys.poll(store, Date.now());
    expect(keys.find(NODE_KEY, 7)).toMatchObject({
      ratePerMinute: 1_200,
      allowedOrigins: [],
      appShare: 100,
    });
  });

  it("carries a key's websites and rate and its app's share", async () => {
    await push([
      {
        ...old(NODE_KEY, 7),
        rate_per_minute: 60,
        allowed_origins: ["shop.example", "*.shop.example"],
        app_quota_share: 50,
      },
      { ...old(PYTHON_KEY, 7), allowed_origins: [], app_quota_share: 50 },
    ]);
    const keys = new Keys();
    await keys.poll(store, Date.now());
    expect(keys.find(NODE_KEY, 7)).toMatchObject({
      ratePerMinute: 60,
      allowedOrigins: ["shop.example", "*.shop.example"],
      appShare: 50,
    });
    expect(keys.find(PYTHON_KEY, 7)).toMatchObject({
      ratePerMinute: 1_200,
      allowedOrigins: [],
      appShare: 50,
    });
  });
});
