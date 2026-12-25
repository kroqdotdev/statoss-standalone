import { describe, expect, it } from "vitest";
import type { ChClient, ChParams } from "./clickhouse";
import {
  EXPLORE_WINDOW_MAX_MS,
  encodeEventCursor,
  eventPage,
  levelVolume,
  readEventCursor,
  readExploreWindow,
  type PageWay,
} from "./explore-view";
import {
  dashedId,
  exploreEvents,
  exploreVolume,
  type ExploreQuery,
  type ExploreRow,
} from "./issue-events";
import { RULES_PER_QUERY, type RuleFields } from "./schema-sql";
import { volumeOf, volumeStep } from "./volume";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const T = Date.UTC(2026, 9, 10, 12, 0, 0);

const hex = (n: number) => n.toString(16).padStart(32, "0");

describe("the event cursor", () => {
  it("reads back what it writes, as the API's {t, i} in base64url", () => {
    const c = encodeEventCursor({ at: T, id: hex(42) });
    expect(c).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(c, "base64url").toString("utf8"))).toEqual({
      t: T,
      i: hex(42),
    });
    expect(readEventCursor(c)).toEqual({ ts: T, id: hex(42) });
  });

  it("refuses one it did not write", () => {
    const enc = (v: unknown) =>
      Buffer.from(JSON.stringify(v)).toString("base64url");
    for (const bad of [
      "",
      "nope!",
      "a".repeat(201),
      Buffer.from("not json").toString("base64url"),
      enc([T, hex(1)]),
      enc(null),
      enc({ t: T }),
      enc({ i: hex(1) }),
      enc({ t: -1, i: hex(1) }),
      enc({ t: 1.5, i: hex(1) }),
      enc({ t: String(T), i: hex(1) }),
      enc({ t: T, i: "zz" }),
      enc({ t: T, i: dashedId(hex(1)) }),
      enc({ t: T, i: hex(1).toUpperCase().replace(/0/g, "A") }),
      enc({ t: T, i: hex(1).slice(1) }),
    ])
      expect(readEventCursor(bad), bad).toBeNull();
  });
});

describe("Explore's window", () => {
  it("reads whole ms, from before to, at most 91 days, so the 90-day chart's whole buckets fit", () => {
    expect(readExploreWindow(String(T - DAY), String(T))).toEqual({
      from: T - DAY,
      to: T,
    });
    expect(
      readExploreWindow(String(T - EXPLORE_WINDOW_MAX_MS), String(T)),
    ).not.toBeNull();
    for (const [f, t] of [
      ["", ""],
      [String(T), String(T)],
      [String(T), String(T - 1)],
      [String(T - EXPLORE_WINDOW_MAX_MS - 1), String(T)],
      ["1.5", String(T)],
      ["-1", String(T)],
      ["1e9", String(T)],
    ])
      expect(readExploreWindow(f, t), `${f} ${t}`).toBeNull();
  });
});

interface Fake {
  app: number;
  id: string;
  at: number;
}

/**
 * errors.events as Explore's list asks it: the apps a batch names, the
 * keyset either way, ordered and cut as the statement says.
 */
function fakeEvents(events: Fake[]) {
  const asked: { sql: string; params: ChParams }[] = [];
  const ch: ChClient = {
    async query<R>(sql: string, params: ChParams = {}) {
      asked.push({ sql, params });
      const apps = (params.apps as number[]).map(Number);
      const key = (e: Fake) => [e.at, dashedId(e.id)] as const;
      const below = (e: Fake, ts: number, id: string) =>
        key(e)[0] < ts || (key(e)[0] === ts && key(e)[1] < id);
      const above = (e: Fake, ts: number, id: string) =>
        key(e)[0] > ts || (key(e)[0] === ts && key(e)[1] > id);
      let rows = events.filter(
        (e) =>
          apps.includes(e.app) &&
          e.at >= Number(params.from) &&
          e.at < Number(params.to),
      );
      if (params.bts !== undefined)
        rows = rows.filter((e) =>
          below(e, Number(params.bts), String(params.bid)),
        );
      if (params.ats !== undefined)
        rows = rows.filter((e) =>
          above(e, Number(params.ats), String(params.aid)),
        );
      const asc = /ORDER BY ts ASC, toString\(event_id\) ASC/.test(sql);
      rows.sort((x, y) => {
        const d = x.at - y.at || (dashedId(x.id) < dashedId(y.id) ? -1 : 1);
        return asc ? d : -d;
      });
      return rows.slice(0, Number(params.limit)).map((e) => ({
        id: dashedId(e.id),
        at: String(e.at),
        lvl: "error",
        cat: "",
        title: "t",
        culprit: "",
        environment: "",
        release: "",
        app_num: e.app,
        hash: "1",
      })) as R[];
    },
    async insert() {},
  };
  return { ch, asked };
}

/** One page as the Explore page reads it, from a cursor or none. */
async function readPage(
  ch: ChClient,
  q: ExploreQuery,
  limit: number,
  way: PageWay,
  cursor: string | null,
) {
  const edge = cursor ? readEventCursor(cursor) : null;
  const rows = await exploreEvents(ch, {
    ...q,
    ...(edge && way === "older" ? { before: edge } : {}),
    ...(edge && way === "newer" ? { after: edge } : {}),
    limit: limit + 1,
  });
  return eventPage(rows, limit, way);
}

const ids = (rows: ExploreRow[]) => rows.map((r) => r.id);

describe("Explore's pages", () => {
  // Three apps, many events at the same few times, and ids out of order.
  const events: Fake[] = [];
  for (let i = 0; i < 47; i++)
    events.push({
      app: 1 + (i % 3),
      id: hex(((i * 7919) % 1000) + 1),
      at: T - Math.floor(i / 6) * 1000,
    });
  const newestFirst = [...events]
    .sort((x, y) => y.at - x.at || (x.id < y.id ? 1 : -1))
    .map((e) => e.id);
  const base: ExploreQuery = {
    appNums: [1, 2, 3],
    env: null,
    text: "",
    from: T - DAY,
    to: T + 1,
  };
  // Apps 1 and 2 with enough rules to go in two statements; 3, with
  // none, rides with the first.
  const rule: RuleFields = {
    position: 0,
    subject: "message",
    tagKey: null,
    match: "contains",
    value: "x",
    level: "warning",
    category: null,
  };
  const many = Array.from({ length: RULES_PER_QUERY - 10 }, () => rule);
  const split: ExploreQuery = {
    ...base,
    rules: new Map([
      [1, many],
      [2, many],
    ]),
  };

  for (const [name, q] of [
    ["one statement", base],
    ["rules in two statements", split],
  ] as const)
    it(`walks back and forward with no repeats or gaps, ties at one time (${name})`, async () => {
      const { ch, asked } = fakeEvents(events);
      const limit = 5;
      const pages: ExploreRow[][] = [];
      let page = await readPage(ch, q, limit, "first", null);
      expect(page.newer).toBeNull();
      pages.push(page.rows);
      while (page.older) {
        page = await readPage(ch, q, limit, "older", page.older);
        expect(page.newer).not.toBeNull();
        pages.push(page.rows);
      }
      expect(pages.flat().map((r) => r.id)).toEqual(newestFirst);
      expect(pages.every((p) => p.length === limit || p === pages.at(-1))).toBe(
        true,
      );
      expect(page.older).toBeNull();
      // And forward again from the last page: the same pages, in turn.
      for (let i = pages.length - 2; i >= 0; i--) {
        page = await readPage(ch, q, limit, "newer", page.newer);
        expect(ids(page.rows)).toEqual(ids(pages[i]));
        expect(page.older).not.toBeNull();
      }
      expect(page.newer).toBeNull();
      if (q === split) {
        // Two statements a page, each with its own rules.
        expect(
          new Set(asked.map((a) => JSON.stringify(a.params.apps))),
        ).toEqual(new Set(["[1,3]", "[2]"]));
      } else expect(asked).toHaveLength(pages.length * 2 - 1);
    });

  it("asks the keyset either way, newest first or nearest first", async () => {
    const { ch, asked } = fakeEvents(events);
    const at = { ts: T - 2000, id: hex(500) };
    await exploreEvents(ch, { ...base, before: at, limit: 3 });
    await exploreEvents(ch, { ...base, after: at, limit: 3 });
    expect(asked[0].sql).toContain(
      "(ts, toString(event_id)) < (fromUnixTimestamp64Milli({bts:Int64}), {bid:String})",
    );
    expect(asked[0].sql).toContain("ORDER BY ts DESC, toString(event_id) DESC");
    expect(asked[0].params).toMatchObject({ bts: at.ts, bid: dashedId(at.id) });
    expect(asked[1].sql).toContain(
      "(ts, toString(event_id)) > (fromUnixTimestamp64Milli({ats:Int64}), {aid:String})",
    );
    expect(asked[1].sql).toContain("ORDER BY ts ASC, toString(event_id) ASC");
    expect(asked[1].params).toMatchObject({ ats: at.ts, aid: dashedId(at.id) });
  });

  it("says which way more pages are", () => {
    const row = (n: number) => ({ at: T - n, id: hex(n) });
    const rows = [row(1), row(2), row(3)];
    const c = (n: number) => encodeEventCursor(row(n));
    expect(eventPage(rows, 2, "first")).toEqual({
      rows: [row(1), row(2)],
      older: c(2),
      newer: null,
    });
    expect(eventPage(rows.slice(0, 2), 2, "first")).toMatchObject({
      older: null,
      newer: null,
    });
    expect(eventPage(rows, 2, "older")).toEqual({
      rows: [row(1), row(2)],
      older: c(2),
      newer: c(1),
    });
    // Forward, the one over is the newest: it is left off the top.
    expect(eventPage(rows, 2, "newer")).toEqual({
      rows: [row(2), row(3)],
      older: c(3),
      newer: c(2),
    });
    expect(eventPage(rows.slice(1), 2, "newer")).toEqual({
      rows: [row(2), row(3)],
      older: c(3),
      newer: null,
    });
    expect(eventPage([], 2, "older")).toEqual({
      rows: [],
      older: null,
      newer: null,
    });
  });
});

describe("Explore's chart", () => {
  it("sizes buckets to the range: 60 to 120 of them for each of Explore's ranges", () => {
    const cases: Array<[number, number]> = [
      [HOUR, 60],
      [DAY, 900],
      [7 * DAY, 7200],
      [14 * DAY, 10800],
      [30 * DAY, 21600],
      [90 * DAY, 86400],
    ];
    for (const [span, step] of cases) {
      expect(volumeStep(span), `${span}`).toBe(step);
      // Laid on whole buckets from any start, one more at most.
      const v = volumeOf([], T - span + 1234, T, step);
      expect(v.buckets.length).toBeGreaterThanOrEqual(60);
      expect(v.buckets.length).toBeLessThanOrEqual(121);
    }
    // A dragged window of minutes counts in seconds.
    expect(volumeStep(10 * 60_000)).toBe(5);
  });

  it("lays counts into whole buckets, every one there, none outside", () => {
    const step = 900;
    const stepMs = step * 1000;
    const from = T - DAY + 1;
    const lo = Math.floor(from / stepMs) * stepMs;
    const v = volumeOf(
      [
        { at: lo, key: "error", n: 2 },
        { at: lo, key: "warning", n: 1 },
        { at: lo + 3 * stepMs, key: "error", n: 4 },
        { at: lo - stepMs, key: "error", n: 9 },
        { at: T + DAY, key: "error", n: 9 },
      ],
      from,
      T,
      step,
    );
    expect(v.from).toBe(new Date(lo).toISOString());
    expect(v.interval).toBe(step);
    expect(v.buckets).toHaveLength(Math.ceil(T / stepMs) - lo / stepMs);
    expect(v.total).toBe(7);
    expect(v.levels).toEqual({ error: 6, warning: 1 });
    expect(v.buckets[0]).toMatchObject({
      total: 3,
      levels: { error: 2, warning: 1 },
    });
    expect(v.buckets[3].total).toBe(4);
    expect(v.buckets[1]).toMatchObject({ total: 0, levels: {} });
  });

  it("stacks levels as each app's schema shows them, the highest first", () => {
    const shown = {
      fatal: { label: "Fatal", color: "c1", like: "fatal", severity: 50 },
      error: { label: "Error", color: "c2", like: "error", severity: 40 },
      info: { label: "Info", color: "c3", like: "info", severity: 20 },
    } as const;
    const out = levelVolume(
      [
        { appNum: 1, level: "info", at: T, n: 1 },
        { appNum: 1, level: "error", at: T, n: 2 },
        // App 2 calls its errors "err": its schema merges them into error.
        { appNum: 2, level: "err", at: T, n: 3 },
        { appNum: 2, level: "fatal", at: T, n: 4 },
      ],
      (num, raw) => {
        const key = raw === "err" ? "error" : (raw as keyof typeof shown);
        return { key, ...shown[key] };
      },
    );
    expect(out.series.map((s) => s.key)).toEqual(["fatal", "error", "info"]);
    expect(out.series[0]).toEqual({
      key: "fatal",
      label: "Fatal",
      color: "c1",
      like: "fatal",
    });
    const v = volumeOf(out.counts, T - HOUR, T + 1, 60);
    expect(v.levels).toEqual({ info: 1, error: 5, fatal: 4 });
  });

  it("counts the search in one grouped statement over the whole range", async () => {
    const asked: { sql: string; params: ChParams }[] = [];
    const ch: ChClient = {
      async query<R>(sql: string, params: ChParams = {}) {
        asked.push({ sql, params });
        return [
          { app_num: 1, lvl: "error", b: String(T / 60_000), n: "3" },
        ] as R[];
      },
      async insert() {},
    };
    const counts = await exploreVolume(
      ch,
      {
        appNums: [1, 2],
        env: "production",
        levels: new Map([
          [1, ["error"]],
          [2, ["error"]],
        ]),
        text: "timeout",
        from: T - HOUR,
        to: T,
        before: { ts: T, id: hex(1) },
      },
      60_000,
    );
    expect(asked).toHaveLength(1);
    const { sql, params } = asked[0];
    expect(sql).toMatch(/^\s*WITH .* AS lvl, .* AS cat\s+SELECT app_num, lvl,/);
    expect(sql).toContain("GROUP BY app_num, lvl, b");
    expect(sql).toContain("positionCaseInsensitiveUTF8(title, {text:String})");
    expect(sql).toContain("has({elv0:Array(String)}, lvl)");
    // The range, never a page of it.
    expect(sql).not.toContain("toString(event_id)) <");
    expect(params).toMatchObject({
      apps: [1, 2],
      env: "production",
      text: "timeout",
      from: T - HOUR,
      to: T,
      step: 60_000,
    });
    expect(counts).toEqual([{ appNum: 1, level: "error", at: T, n: 3 }]);
  });
});
