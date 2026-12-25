import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClickHouse } from "./clickhouse.ts";
import { parseEnvelope } from "./envelope.ts";
import type { StoredEvent } from "./event.ts";
import {
  APP_DEBUG_ID,
  appKey,
  bundleFixture,
  sourceFileRows,
  thrownFrames,
  until,
} from "./fixtures/helpers.ts";
import { type Deps, MapQueue, ingestEnvelope, newStats } from "./ingest.ts";
import { Buckets, Quotas } from "./limits.ts";
import { randomHexId } from "./normalize.ts";
import { Outcomes } from "./outcomes.ts";
import { uuid } from "./rows.ts";
import {
  ClickHouseFiles,
  MAP_MAX,
  SOURCE_MAX,
  Symbolicator,
} from "./symbolicate.ts";
import { Writer } from "./writer.ts";

/** A time `n` days back, as ClickHouse reads it: uploads expire after 90 days. */
const daysAgo = (n: number) =>
  new Date(Date.now() - n * 86_400_000)
    .toISOString()
    .slice(0, 23)
    .replace("T", " ");

/**
 * Mapping against a real ClickHouse with schema.sql applied:
 * rows put into errors.source_files as the app writes them, then an event through ingest, mapped and
 * written to errors.events. Skipped unless CLICKHOUSE_TEST_URL is set:
 *
 *   docker run -d --name ch-test -p 18123:8123 \
 *     --log-opt max-size=50m --log-opt max-file=3 \
 *     -e CLICKHOUSE_SKIP_USER_SETUP=1 clickhouse/clickhouse-server:26.8.37.168
 *   CLICKHOUSE_TEST_URL=http://localhost:18123 pnpm vitest run symbolicate.live
 */

const url = process.env.CLICKHOUSE_TEST_URL;
// An app number of its own, so other tests' rows are left alone.
const APP = 3_000_000_000 + Math.floor(Math.random() * 1_000_000_000);
const APP_JS = "/srv/app/dist/app.min.js";
const OTHER_ID = "33333333-3333-4333-8333-333333333333";

describe.skipIf(!url)("source maps from ClickHouse", () => {
  let ch: ClickHouse;
  const rows = sourceFileRows(bundleFixture("app").map);
  const row = (
    kind: string,
    name: string,
    content: string,
    over: Record<string, unknown> = {},
  ) =>
    JSON.stringify({
      app_num: APP,
      debug_id: APP_DEBUG_ID,
      kind,
      name,
      content,
      ...over,
    });

  beforeAll(async () => {
    ch = new ClickHouse({ url: url!, user: "default", password: "" });
    for (const statement of readFileSync(
      new URL("./schema.sql", import.meta.url),
      "utf8",
    )
      .replace(/--.*$/gm, "")
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s !== ""))
      await ch.text(statement);
    await ch.insert("errors.source_files", [
      row("map", "~/dist/app.min.js", rows.map),
      ...[...rows.sources].map(([i, text]) => row("source", String(i), text)),
      row("source", "7", 'const price = "12,50 kr"; // æøå 🙂\n'),
      // Two uploads of one map: the newest is read before a merge.
      row("map", "~/a.js", '{"old":true}', {
        debug_id: OTHER_ID,
        uploaded: daysAgo(2),
      }),
      row("map", "~/a.js", '{"new":true}', {
        debug_id: OTHER_ID,
        uploaded: daysAgo(1),
      }),
    ]);
  });

  afterAll(async () => {
    if (!ch) return;
    await ch.text(
      "DELETE FROM errors.source_files WHERE app_num = {app:UInt32}",
      {
        app: String(APP),
      },
    );
    await ch.text("DELETE FROM errors.events WHERE app_num = {app:UInt32}", {
      app: String(APP),
    });
  });

  it("reads a map and its sources as they were stored, and nothing more", async () => {
    const files = new ClickHouseFiles(ch);
    expect(await files.map(APP, APP_DEBUG_ID, MAP_MAX)).toBe(rows.map);
    expect(await files.source(APP, APP_DEBUG_ID, 0, SOURCE_MAX)).toBe(
      rows.sources.get(0),
    );
    expect(await files.source(APP, APP_DEBUG_ID, 7, SOURCE_MAX)).toBe(
      'const price = "12,50 kr"; // æøå 🙂\n',
    );
    expect(await files.map(APP, OTHER_ID, MAP_MAX)).toBe('{"new":true}');
    // Over the limit, not there, or another app's: nothing.
    expect(await files.map(APP, APP_DEBUG_ID, 100)).toBeNull();
    expect(await files.source(APP, APP_DEBUG_ID, 1, SOURCE_MAX)).toBeNull();
    expect(await files.map(APP + 1, APP_DEBUG_ID, MAP_MAX)).toBeNull();
  });

  it("maps an event end to end, into errors.events", async () => {
    const writer = new Writer(ch);
    const deps: Deps = {
      buckets: new Buckets(),
      quotas: new Quotas(),
      appQuotas: new Quotas(),
      writer,
      outcomes: new Outcomes(),
      stats: newStats(),
      mapper: new MapQueue(new Symbolicator(new ClickHouseFiles(ch))),
    };
    const eventId = randomHexId();
    const event = {
      event_id: eventId,
      platform: "node",
      exception: {
        values: [
          {
            type: "TypeError",
            value: "Cannot read properties of undefined (reading 'missing')",
            stacktrace: {
              frames: thrownFrames(bundleFixture("app").code, APP_JS),
            },
          },
        ],
      },
      debug_meta: {
        images: [
          { type: "sourcemap", code_file: APP_JS, debug_id: APP_DEBUG_ID },
        ],
      },
    };
    const answer = ingestEnvelope(
      parseEnvelope(
        Buffer.from(`{}\n{"type":"event"}\n${JSON.stringify(event)}\n`),
      ),
      { key: appKey({ appNum: APP }), received: Date.now(), clientIp: "" },
      deps,
    );
    expect(answer.status).toBe(200);
    await until(() => deps.mapper!.size === 0, 10_000);
    expect(deps.stats.mapped).toBe(1);
    expect(await writer.drain(Date.now() + 10_000)).toBe(true);

    const [stored] = await ch.select(
      "SELECT body FROM errors.events WHERE app_num = {app:UInt32} AND event_id = {id:UUID} FORMAT JSONEachRow",
      { app: String(APP), id: uuid(eventId) },
    );
    const body = JSON.parse(stored.body as string) as StoredEvent;
    expect(
      body.exceptions[0].frames.map((f) => [
        f.function,
        f.file,
        f.line,
        f.column,
      ]),
    ).toEqual([
      ["?", "../src/app.ts", 8, 10],
      ["?", "../src/app.ts", 8, 1],
      ["checkout", "../src/app.ts", 6, 10],
      ["loadCart", "../src/app.ts", 2, 88],
    ]);
    expect(body.exceptions[0].frames[3]).toMatchObject({
      path: "/srv/app/src/app.ts",
      contextLine:
        "  const cart = (globalThis as unknown as { carts: Record<string, { price: number }> }).carts[id];",
      minified: { path: APP_JS, line: 3, column: 44, function: "n" },
    });
    expect(body.culprit).toBe("loadCart (../src/app.ts)");
  });
});
