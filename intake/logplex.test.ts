import { describe, expect, it } from "vitest";
import { type Draft, finishLine } from "./loglines.ts";
import {
  FRAMES_PER_APP,
  FrameIds,
  LogplexError,
  logfmt,
  readLogplex,
  syslogLine,
} from "./logplex.ts";

const RECEIVED = Date.parse("2026-10-08T12:00:00Z");

function finish(d: Draft | null) {
  if (!d) throw new Error("no line");
  const row = finishLine(d, { received: RECEIVED, retentionDays: 14 });
  if (row === "too_old") throw new Error("too old");
  return row;
}

const frame = (msg: string) => `${Buffer.byteLength(msg)} ${msg}`;

describe("readLogplex", () => {
  it("reads devcenter.heroku.com's example body", () => {
    const body =
      "83 <40>1 2012-11-30T06:45:29+00:00 host app web.3 - State changed from starting to up\n" +
      "119 <40>1 2012-11-30T06:45:26+00:00 host app web.3 - Starting process with command `bundle exec rackup config.ru -p 24405`\n";
    const { total, lines } = readLogplex(Buffer.from(body), 5000);
    expect(total).toBe(2);
    const first = finishLine(lines[0]!, {
      received: Date.parse("2012-11-30T07:00:00Z"),
      retentionDays: 14,
    });
    expect(first).toMatchObject({
      source: "heroku",
      service: "web",
      severityNumber: 21, // <40>: facility 5, severity 0
      body: "State changed from starting to up",
      time: { ms: Date.parse("2012-11-30T06:45:29Z"), ns: 0 },
      attributes: [
        ["heroku.source", "app"],
        ["heroku.dyno", "web.3"],
      ],
    });
  });

  it("counts frames by bytes, not characters", () => {
    const body =
      frame(
        "<190>1 2026-10-08T11:59:00.123456+00:00 host app worker.1 - priced at 12,50 kr æøå",
      ) + frame("<190>1 2026-10-08T11:59:01+00:00 host app worker.1 - next");
    const { lines } = readLogplex(Buffer.from(body), 10);
    expect(lines.map((l) => finish(l).body)).toEqual([
      "priced at 12,50 kr æøå",
      "next",
    ]);
    expect(finish(lines[0]).time).toEqual({
      ms: Date.parse("2026-10-08T11:59:00.123Z"),
      ns: 456000,
    });
    expect(finish(lines[0]).severityNumber).toBe(9);
  });

  it("reads the router's logfmt into attributes, and its level from at=", () => {
    const msg =
      '<158>1 2026-10-08T11:59:00+00:00 host heroku router - at=error code=H12 desc="Request timeout" method=GET path="/orders?token=abc" host=shop.herokuapp.com request_id=8601b555 fwd="1.2.3.4" dyno=web.1 connect=0ms service=30000ms status=503 bytes=0 protocol=https';
    const row = finish(readLogplex(Buffer.from(frame(msg)), 10).lines[0]);
    expect(row).toMatchObject({
      service: "router",
      severityNumber: 17,
      severityText: "error",
    });
    const attrs = Object.fromEntries(row.attributes);
    expect(attrs).toMatchObject({
      "heroku.source": "heroku",
      "heroku.dyno": "router",
      at: "error",
      code: "H12",
      desc: "Request timeout",
      status: "503",
      path: "/orders?token=[Filtered]",
    });
    expect(row.body).toContain('path="/orders?token=[Filtered]"');
  });

  it("reads an app writing JSON lines as /logs does", () => {
    const msg =
      '<190>1 2026-10-08T11:59:00+00:00 host app web.2 - {"level":"error","msg":"charge failed","orderId":7}';
    const row = finish(readLogplex(Buffer.from(frame(msg)), 10).lines[0]);
    expect(row).toMatchObject({
      body: "charge failed",
      severityNumber: 17,
      service: "web",
    });
    expect(Object.fromEntries(row.attributes).orderId).toBe("7");
  });

  it("counts frames past the limit and marks one that is not syslog", () => {
    const body =
      Array.from({ length: 6 }, (_, i) =>
        frame(`<190>1 2026-10-08T11:59:0${i}+00:00 host app web.1 - l${i}`),
      ).join("") + frame("not syslog at all");
    const batch = readLogplex(Buffer.from(body), 5);
    expect(batch.total).toBe(7);
    expect(batch.lines).toHaveLength(5);
    expect(
      readLogplex(Buffer.from(frame("not syslog at all")), 5).lines,
    ).toEqual([null]);
  });

  it("refuses a body whose framing breaks", () => {
    for (const bad of [
      "<190>1 no length",
      "99 <190>1 short",
      "12x <190>1",
      "0 ",
    ])
      expect(() => readLogplex(Buffer.from(bad), 10)).toThrow(LogplexError);
    expect(readLogplex(Buffer.from("\n"), 10)).toEqual({ total: 0, lines: [] });
  });
});

describe("syslogLine and logfmt", () => {
  it("leaves out what Heroku sends as -", () => {
    const d = syslogLine("<14>1 - - - - - hello")!;
    expect(d.time).toBeNull();
    expect(d.attributes).toEqual([]);
    expect(d.service).toBe("");
  });

  it("reads quoted values with escapes", () => {
    expect(logfmt('a=1 b="two words" c="say \\"hi\\"" d= e')).toEqual([
      ["a", "1"],
      ["b", "two words"],
      ["c", 'say "hi"'],
      ["d", ""],
    ]);
  });
});

describe("FrameIds", () => {
  it("remembers a frame for ten minutes, per app", () => {
    const ids = new FrameIds();
    ids.add(7, "f1", 0);
    expect(ids.has(7, "f1", 9 * 60_000)).toBe(true);
    expect(ids.has(8, "f1", 9 * 60_000)).toBe(false);
    expect(ids.has(7, "f1", 10 * 60_000)).toBe(false);
    expect(ids.size).toBe(0);
  });

  it("holds at most its bound, forgetting the oldest", () => {
    const ids = new FrameIds(10 * 60_000, 3);
    for (const id of ["a", "b", "c", "d"]) ids.add(1, id, 0);
    expect(ids.size).toBe(3);
    expect(ids.has(1, "a", 1)).toBe(false);
    expect(ids.has(1, "d", 1)).toBe(true);
  });

  it("holds at most 10,000 for one app, so it cannot push out another's", () => {
    const ids = new FrameIds();
    ids.add(2, "keep", 0);
    for (let i = 0; i < FRAMES_PER_APP + 5; i++) ids.add(1, `f${i}`, 1);
    expect(FRAMES_PER_APP).toBe(10_000);
    expect(ids.size).toBe(FRAMES_PER_APP + 1);
    expect(ids.has(1, "f0", 2)).toBe(false);
    expect(ids.has(1, "f4", 2)).toBe(false);
    expect(ids.has(1, "f5", 2)).toBe(true);
    expect(ids.has(2, "keep", 2)).toBe(true);
  });

  it("keeps its counts straight as frames expire and come again", () => {
    const ids = new FrameIds(10 * 60_000, 100, 2);
    ids.add(1, "a", 0);
    ids.add(1, "b", 1);
    // Seen again: refreshed, not counted twice.
    ids.add(1, "a", 2);
    expect(ids.size).toBe(2);
    expect(ids.has(1, "b", 3)).toBe(true);
    ids.add(1, "c", 3);
    expect(ids.has(1, "b", 4)).toBe(false);
    expect(ids.has(1, "a", 4)).toBe(true);
    // Everything expires; the app's room is back.
    expect(ids.has(1, "a", 20 * 60_000)).toBe(false);
    expect(ids.size).toBe(0);
    ids.add(1, "d", 20 * 60_000);
    ids.add(1, "e", 20 * 60_000);
    expect(ids.size).toBe(2);
  });
});
