import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ClickHouse,
  type InsertResult,
  type Row,
  type Store,
} from "./clickhouse.ts";
import { readJsonLines } from "./drains.ts";
import { parseEnvelope } from "./envelope.ts";
import { appKey, envelopeFixture, eventFixture } from "./fixtures/helpers.ts";
import { Keys } from "./keys.ts";
import { Buckets, DailyBytes } from "./limits.ts";
import { readLogplex } from "./logplex.ts";
import { draft, finishLine } from "./loglines.ts";
import { LOG_LINES_MAX, type LogDeps, newLogStats, takeLogs } from "./logs.ts";
import { normalizeEvent } from "./normalize.ts";
import { readOtlpProto } from "./otlp.ts";
import { Outcomes } from "./outcomes.ts";
import { eventLine, logLine } from "./rows.ts";
import { makeTables, readSchema } from "./schema.ts";
import { readSentryLogs } from "./sentrylogs.ts";
import { Writer } from "./writer.ts";

/**
 * Logs against a real ClickHouse, with two users, as deploy/errors/README.md
 * has them for an intake that may only write: schema.sql applied by a user
 * with every grant, and the intake signing in with that page's grants.
 * Everything lives in a database of its
 * own (schema.sql with `errors.` renamed), dropped afterwards. Skipped
 * unless CLICKHOUSE_TEST_URL is set, and the default user there may make
 * users:
 *
 *   CLICKHOUSE_TEST_URL=http://localhost:18124 pnpm vitest run logs.live
 */

const url = process.env.CLICKHOUSE_TEST_URL;
const tag = randomBytes(4).toString("hex");
const DB = `logs_live_${tag}`;
const STATOSS = `logs_live_statoss_${tag}`;
const INTAKE = `logs_live_intake_${tag}`;
const PASSWORD = randomBytes(12).toString("hex");
const root = (file: string) => new URL(`../${file}`, import.meta.url);
const ours = (sql: string) =>
  sql
    .replace(/\berrors\./g, `${DB}.`)
    .replace(/DATABASE IF NOT EXISTS errors\b/, `DATABASE IF NOT EXISTS ${DB}`);

/** The intake's writes, into this test's database. */
class Renamed implements Store {
  private inner: ClickHouse;
  constructor(inner: ClickHouse) {
    this.inner = inner;
  }
  select(sql: string, params?: Record<string, string>): Promise<Row[]> {
    return this.inner.select(ours(sql), params);
  }
  insert(
    table: string,
    lines: string[],
    token?: string,
  ): Promise<InsertResult> {
    return this.inner.insert(ours(table), lines, token);
  }
}

describe.skipIf(!url)("logs in ClickHouse", () => {
  let admin: ClickHouse;
  let statoss: ClickHouse;
  let intake: ClickHouse;
  const NOW = Date.now();
  const key = appKey({ appNum: 4_200_000_000, logsRetentionDays: 14 });

  const rows = async (sql: string) =>
    admin.select(`${ours(sql)} FORMAT JSONEachRow`);

  beforeAll(async () => {
    admin = new ClickHouse({ url: url!, user: "default", password: "" });
    await admin.text(`CREATE USER ${STATOSS} IDENTIFIED BY '${PASSWORD}'`);
    await admin.text(
      `GRANT CURRENT GRANTS ON *.* TO ${STATOSS} WITH GRANT OPTION`,
    );
    statoss = new ClickHouse({ url: url!, user: STATOSS, password: PASSWORD });
    await makeTables(statoss, readSchema().map(ours));
    await admin.text(`CREATE USER ${INTAKE} IDENTIFIED BY '${PASSWORD}'`);
    const grants = [
      ...readFileSync(root("deploy/errors/README.md"), "utf8").matchAll(
        /^(GRANT [\w ]+ ON errors\.\w+) TO intake;$/gm,
      ),
    ].map((m) => m[1]);
    expect(grants).toContain("GRANT INSERT ON errors.logs");
    for (const g of grants) await statoss.text(`${ours(g)} TO ${INTAKE}`);
    intake = new ClickHouse({ url: url!, user: INTAKE, password: PASSWORD });
  });

  afterAll(async () => {
    if (!admin) return;
    await admin.text(`DROP DATABASE IF EXISTS ${DB} SYNC`);
    await admin.text(`DROP USER IF EXISTS ${STATOSS}, ${INTAKE}`);
  });

  it("writes every way in's lines as the intake user, and the view sums them", async () => {
    const deps: LogDeps = {
      writer: new Writer(new Renamed(intake), { batch: 20_000 }),
      daily: new DailyBytes(),
      buckets: new Buckets(),
      outcomes: new Outcomes(),
      stats: newLogStats(),
    };
    const fixture = (name: string) =>
      readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
    const node = parseEnvelope(envelopeFixture("node-logs")).items[0].payload;
    const frame = (msg: string) => `${Buffer.byteLength(msg)} ${msg}`;
    const batches = [
      readOtlpProto(fixture("otlp-proto.body"), LOG_LINES_MAX),
      readSentryLogs(node, LOG_LINES_MAX)!,
      readJsonLines(
        Buffer.from(
          '{"level":"warn","msg":"disk 91% full on /dev/sda1","time":"2026-10-08T21:00:00.123456789Z"}',
        ),
        LOG_LINES_MAX,
      ),
      readLogplex(
        Buffer.from(
          frame(
            '<158>1 2026-10-08T21:00:00+00:00 host heroku router - at=info method=GET path="/" status=200',
          ),
        ),
        LOG_LINES_MAX,
      ),
    ];
    // Recent times, so the TTL keeps them.
    for (const b of batches)
      for (const d of b.lines)
        if (d) d.time = { ms: NOW - 60_000, ns: 123_456 };
    for (const b of batches) {
      const r = takeLogs({ ...b, rawBytes: 1 }, key, deps, { received: NOW });
      expect(r.refusal).toBeNull();
    }
    expect(await deps.writer.drain(Date.now() + 20_000)).toBe(true);
    expect(deps.writer.refused.get("errors.logs") ?? 0).toBe(0);

    const [all] = await rows(
      `SELECT count() AS n, sum(bytes) AS b, countIf(observed > now64(3) - INTERVAL 5 MINUTE) AS seen, countIf(pattern != '' AND pattern_hash = cityHash64(pattern)) AS patterned, min(toUnixTimestamp64Nano(ts) % 1000000) AS sub FROM errors.logs WHERE app_num = ${key.appNum}`,
    );
    expect(Number(all.n)).toBe(3 + 6 + 1 + 1);
    expect(Number(all.seen)).toBe(11);
    expect(Number(all.patterned)).toBe(11);
    expect(Number(all.sub)).toBe(123_456);
    const [volume] = await rows(
      `SELECT sum(lines) AS n, sum(bytes) AS b FROM errors.logs_volume WHERE app_num = ${key.appNum}`,
    );
    expect(Number(volume.n)).toBe(11);
    expect(Number(volume.b)).toBe(Number(all.b));
    const levels = await rows(
      `SELECT severity_range AS r, sum(lines) AS n FROM errors.logs_volume WHERE app_num = ${key.appNum} GROUP BY r ORDER BY r`,
    );
    expect(levels.map((l) => [Number(l.r), Number(l.n)])).toEqual([
      [1, 1],
      [2, 1],
      [3, 3],
      [4, 3],
      [5, 2],
      [6, 1],
    ]);
    const [disk] = await rows(
      `SELECT pattern FROM errors.logs WHERE app_num = ${key.appNum} AND body LIKE 'disk%'`,
    );
    expect(disk.pattern).toBe("disk <*>% full on /dev/sda<*>");
  });

  it("keeps a batch sent again once, in the table and the view", async () => {
    const app = key.appNum + 1;
    const row = finishLine(
      draft("json", { body: "once", time: { ms: NOW, ns: 0 } }),
      { received: NOW, retentionDays: 14 },
    );
    if (row === "too_old") throw new Error("too old");
    const lines = [
      logLine({ ...key, appNum: app }, row),
      logLine({ ...key, appNum: app }, row),
    ];
    await intake.insert(`${DB}.logs`, lines, "same-batch");
    await intake.insert(`${DB}.logs`, lines, "same-batch");
    const [n] = await rows(
      `SELECT count() AS n, (SELECT sum(lines) FROM errors.logs_volume WHERE app_num = ${app}) AS v FROM errors.logs WHERE app_num = ${app}`,
    );
    expect(Number(n.n)).toBe(2);
    expect(Number(n.v)).toBe(2);
    await intake.insert(`${DB}.logs`, lines, "another-batch");
    const [m] = await rows(
      `SELECT count() AS n FROM errors.logs WHERE app_num = ${app}`,
    );
    expect(Number(m.n)).toBe(4);
  });

  it("masks quoted values in the pattern and leaves apostrophes in words", async () => {
    const app = key.appNum + 3;
    const cases: [string, string][] = [
      ["It is Bob's order, don't retry", "It is Bob's order, don't retry"],
      ["the users' list and Bob's car", "the users' list and Bob's car"],
      ["café's menu, l'été", "café's menu, l'été"],
      ["O'Brien's 'report' failed", "O'Brien's <*> failed"],
      ["user 'alice' signed in", "user <*> signed in"],
      ["keys 'a' 'b' 'c' done", "keys <*> <*> <*> done"],
      ["'start' and the end 'end'", "<*> and the end <*>"],
      ["value='x',other='y'", "value=<*>,other=<*>"],
      ["said \"hello world\" and 'bye'", "said <*> and <*>"],
      ["height 5'10 and weight 'heavy'", "height <*>'<*> and weight <*>"],
      ["open 'one\nline' closed", "open 'one\nline' closed"],
    ];
    const lines = cases.map(([body]) => {
      const row = finishLine(
        draft("json", { body, time: { ms: NOW, ns: 0 } }),
        { received: NOW, retentionDays: 14 },
      );
      if (row === "too_old") throw new Error("too old");
      return logLine({ ...key, appNum: app }, row);
    });
    await intake.insert(`${DB}.logs`, lines);
    const got = await rows(
      `SELECT body, pattern FROM errors.logs WHERE app_num = ${app}`,
    );
    const patterns = new Map(got.map((r) => [r.body, r.pattern]));
    for (const [body, pattern] of cases)
      expect([body, patterns.get(body)]).toEqual([body, pattern]);
  });

  it("lets the intake user write lines and nothing more", async () => {
    await expect(
      intake.text(`SELECT body FROM ${DB}.logs LIMIT 1`),
    ).rejects.toThrow(/497 ACCESS_DENIED/);
    await expect(
      intake.insert(`${DB}.logs_volume`, [
        '{"app_num":1,"minute":"2026-10-08 00:00:00","severity_range":3,"environment":"","lines":1,"bytes":1}',
      ]),
    ).rejects.toThrow(/497 ACCESS_DENIED/);
    await expect(intake.text(`DROP TABLE ${DB}.logs`)).rejects.toThrow(
      /497 ACCESS_DENIED/,
    );
  });

  it("finds a term with log-query's LIKE, skipping granules by the body index", async () => {
    const plan = await admin.text(
      `EXPLAIN indexes = 1 SELECT id FROM ${DB}.logs WHERE app_num = ${key.appNum} AND lower(body) LIKE '%quokka%'`,
    );
    expect(plan).toMatch(/Name: body_ngrams/);
    const found = await rows(
      `SELECT body FROM errors.logs WHERE app_num = ${key.appNum} AND lower(body) LIKE '%payment declined%'`,
    );
    expect(found.map((r) => r.body).sort()).toEqual([
      "Payment declined",
      '{"message":"Payment declined","code":"card_declined"}',
    ]);
  });

  it("writes an error event's trace", async () => {
    // Dated now: the fixture's own time is clamped to 30 days back, the
    // edge of a 30-day retention.
    const raw = { ...eventFixture("node-exception"), timestamp: NOW / 1000 };
    const n = normalizeEvent(raw, { received: NOW, clientIp: "" })!;
    const app = key.appNum + 2;
    await intake.insert(`${DB}.events`, [
      eventLine({ ...key, appNum: app }, n),
    ]);
    const [e] = await rows(
      `SELECT trace_id FROM errors.events WHERE app_num = ${app}`,
    );
    expect(e.trace_id).toBe("5014bc0afaee445ebf15addcbab2a510");
  });

  it("reads the logs columns of the key snapshot as the intake user", async () => {
    await statoss.insert(`${DB}.app_keys`, [
      JSON.stringify({
        snapshot: 9,
        key: "k1",
        app_num: 1,
        app_id: "a",
        team_id: "t",
        monthly_quota: 0,
        retention_days: 30,
        rate_per_minute: 0,
        logs_on: 1,
        logs_daily_bytes: 5 * 1024 ** 3,
        logs_retention_days: 30,
      }),
    ]);
    await statoss.insert(`${DB}.app_keys_snapshots`, [
      JSON.stringify({ snapshot: 9, rows: 1 }),
    ]);
    const keys = new Keys();
    expect(await keys.poll(new Renamed(intake), NOW)).toBe(true);
    expect(keys.byKeyOnly("k1")).toMatchObject({
      logsOn: true,
      logsDailyBytes: 5 * 1024 ** 3,
      logsRetentionDays: 30,
    });
  });
});
