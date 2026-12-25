import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClickHouse } from "./clickhouse.ts";
import { appKey, eventFixture } from "./fixtures/helpers.ts";
import { normalizeEvent } from "./normalize.ts";
import { checkInLine, eventLine, feedbackLine, outcomeLine } from "./rows.ts";

/**
 * A batch sent again under its token, against a real ClickHouse with
 * schema.sql applied: events, feedback, check-ins and
 * outcomes keep it once, as the log tables do. Everything lives in a
 * database of its own (schema.sql with `errors.` renamed), dropped
 * afterwards. Skipped unless CLICKHOUSE_TEST_URL is set:
 *
 *   CLICKHOUSE_TEST_URL=http://localhost:18124 pnpm vitest run dedup.live
 */

const url = process.env.CLICKHOUSE_TEST_URL;
const DB = `dedup_live_${randomBytes(4).toString("hex")}`;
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

const TABLES = ["events", "feedback", "check_ins", "outcomes"] as const;

describe.skipIf(!url)("a batch sent again, in ClickHouse", () => {
  let admin: ClickHouse;
  const NOW = Date.now();
  const key = appKey({ appNum: 4_200_000_000, retentionDays: 30 });

  const apply = async () => {
    for (const statement of statements) await admin.text(ours(statement));
  };
  const n = async (sql: string) =>
    Number(
      (await admin.select(`${ours(sql)} FORMAT JSONEachRow`))[0].n as string,
    );

  /** The same batch of one row for each table, as intake writes them. */
  function batch(app: number): Record<(typeof TABLES)[number], string[]> {
    // Dated now: the fixture's own time (7 Oct 2026) is clamped to 30 days
    // back, which a 30-day retention expires as it is inserted.
    const event = normalizeEvent(
      { ...eventFixture("node-exception"), timestamp: NOW / 1000 },
      {
        received: NOW,
        clientIp: "",
      },
    )!;
    const as = { ...key, appNum: app };
    return {
      events: [eventLine(as, event)],
      feedback: [
        feedbackLine(as, {
          feedbackId: "0d22d0ba16ec49f089722002f540b431",
          eventId: "",
          ts: NOW,
          name: "Ann",
          email: "ann@example.com",
          message: "It broke",
          url: "",
          environment: "production",
          release: "web@1",
        }),
      ],
      check_ins: [
        checkInLine(as, {
          ts: NOW,
          checkInId: "c1",
          monitorSlug: "nightly",
          status: "ok",
          durationSeconds: 1.5,
          environment: "production",
        }),
      ],
      outcomes: [
        outcomeLine({
          app,
          minute: NOW,
          category: "error",
          outcome: "accepted",
          reason: "",
          quantity: 3,
        }),
      ],
    };
  }

  /** Rows in a table for an app; outcomes by their summed quantity. */
  const held = (table: string, app: number) =>
    n(
      table === "outcomes"
        ? `SELECT sum(quantity) AS n FROM errors.outcomes WHERE app_num = ${app}`
        : `SELECT count() AS n FROM errors.${table} WHERE app_num = ${app}`,
    );

  beforeAll(async () => {
    admin = new ClickHouse({ url: url!, user: "default", password: "" });
    await apply();
  });

  afterAll(async () => {
    if (admin) await admin.text(`DROP DATABASE IF EXISTS ${DB} SYNC`);
  });

  it("keeps a batch sent twice under one token once, and a new token's batch again", async () => {
    const app = key.appNum + 1;
    const rows = batch(app);
    for (const table of TABLES) {
      const token = `${table}-batch-1`;
      await admin.insert(`${DB}.${table}`, rows[table], token);
      await admin.insert(`${DB}.${table}`, rows[table], token);
    }
    expect(await held("events", app)).toBe(1);
    expect(await held("feedback", app)).toBe(1);
    expect(await held("check_ins", app)).toBe(1);
    // Three, not six: the second try was not written.
    expect(await held("outcomes", app)).toBe(3);
    expect(
      await n(
        `SELECT count() AS n FROM errors.outcomes WHERE app_num = ${app}`,
      ),
    ).toBe(1);
    // Another batch is another token, even with the same rows.
    for (const table of TABLES)
      await admin.insert(`${DB}.${table}`, rows[table], `${table}-batch-2`);
    expect(await held("events", app)).toBe(2);
    expect(await held("outcomes", app)).toBe(6);
  });

  it("has the window on every table intake writes, and runs again without change", async () => {
    await apply();
    const window = `SELECT countIf(create_table_query LIKE '%non_replicated_deduplication_window = 1000%') AS n FROM system.tables WHERE database = '${DB}' AND name IN ('events', 'feedback', 'check_ins', 'outcomes', 'logs', 'logs_volume')`;
    expect(await n(window)).toBe(6);
  });
});
