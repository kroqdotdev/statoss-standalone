import { describe, expect, it } from "vitest";
import { RANGE_COLORS } from "./app-schema";
import {
  LEVEL_COLOR_NAMES,
  LEVEL_ORDER,
  LIST_MAX,
  NO_PENDING,
  PENDING_MAX,
  appendOlder,
  catchUp,
  formatLogTime,
  holdTail,
  levelColor,
  listReducer,
  areaHref,
  projectCounts,
  mergeTail,
  msOf,
  facetTerm,
  tailSaid,
  chartKey,
  tailMode,
  zoomOut,
  zoomWindow,
  type Line,
  type ListState,
} from "./logs-view";

const T = Date.UTC(2026, 9, 8, 12);

/** A line `n` ms after T; ids order as times do. */
function line(n: number): Line {
  return {
    id: `${(BigInt(T + n) * BigInt(1_000_000)).toString()}-${n.toString(16).padStart(16, "0")}`,
    appId: "aw",
    appSlug: "web",
    time: new Date(T + n).toISOString().replace("Z", "000000Z"),
    severity: 9,
    level: "info",
    levelLabel: "Info",
    body: `line ${n}`,
    service: "api",
    environment: "production",
    release: "",
    source: "otlp",
    traceId: "",
    spanId: "",
    attributes: {},
    pattern: "42",
  };
}

const lines = (...ns: number[]) => ns.map(line);
const bodies = (ls: Line[]) => ls.map((l) => l.body);

describe("level colours", () => {
  it("are the schema's colours for each severity range", () => {
    expect(LEVEL_COLOR_NAMES).toEqual(RANGE_COLORS);
    expect(LEVEL_ORDER).toEqual([
      "fatal",
      "error",
      "warning",
      "info",
      "debug",
      "trace",
    ]);
    expect(levelColor("error")).toBe("var(--fail)");
    expect(levelColor("warning")).toBe("var(--schema-amber)");
    // Info and below are volume: the chart's ink, never indigo, which says slow.
    expect(levelColor("info")).toBe("var(--chart-ink)");
    expect(levelColor("debug")).toBe("var(--chart-ink-soft)");
    // Trace stacks apart from debug, lighter still.
    expect(levelColor("trace")).not.toBe(levelColor("debug"));
    expect(levelColor("trace")).toContain("var(--chart-ink-soft)");
  });
});

describe("live tail", () => {
  it("shows, holds, stops or is off by what the page is doing", () => {
    const base = { live: true, hidden: false, away: false, open: false };
    expect(tailMode(base)).toBe("showing");
    expect(tailMode({ ...base, away: true })).toBe("held");
    expect(tailMode({ ...base, open: true })).toBe("held");
    expect(tailMode({ ...base, hidden: true, away: true })).toBe("stopped");
    expect(tailMode({ ...base, live: false, hidden: true })).toBe("off");
  });

  it("puts new lines on top, newest first, each once, and lets the oldest go past the most", () => {
    const list = lines(3, 2, 1);
    const merged = mergeTail(list, lines(3, 4, 5));
    expect(bodies(merged.lines)).toEqual([
      "line 5",
      "line 4",
      "line 3",
      "line 2",
      "line 1",
    ]);
    expect(merged.trimmed).toBe(false);
    const same = mergeTail(list, lines(2, 3));
    expect(same.lines).toBe(list);
    const held = mergeTail(list, lines(4, 5), 4);
    expect(bodies(held.lines)).toEqual([
      "line 5",
      "line 4",
      "line 3",
      "line 2",
    ]);
    expect(held.trimmed).toBe(true);
  });

  it("counts what comes while held, and catches up with it on top", () => {
    const list = lines(2, 1);
    let pending = holdTail(NO_PENDING, lines(2, 3, 4), list);
    expect(pending.count).toBe(2);
    expect(bodies(pending.lines)).toEqual(["line 4", "line 3"]);
    pending = holdTail(pending, lines(4, 5), list);
    expect(pending.count).toBe(3);
    const caught = catchUp(list, pending);
    expect(bodies(caught.lines)).toEqual([
      "line 5",
      "line 4",
      "line 3",
      "line 2",
      "line 1",
    ]);
    expect(caught.trimmed).toBe(false);
  });

  it("lets the oldest waiting lines go past the most, and then shows the waiting ones alone", () => {
    const list = lines(2, 1);
    const pending = holdTail(NO_PENDING, lines(3, 4, 5, 6), list, 3);
    expect(pending).toMatchObject({ count: 4, gap: true });
    expect(bodies(pending.lines)).toEqual(["line 6", "line 5", "line 4"]);
    // Lines 1 to 3 would leave a hole above line 2: the list starts again,
    // and paging older goes on from line 4.
    const caught = catchUp(list, pending);
    expect(bodies(caught.lines)).toEqual(["line 6", "line 5", "line 4"]);
    expect(caught.trimmed).toBe(true);
  });

  it("holds new lines behind waiting ones, and pages older under the list", () => {
    const start: ListState = {
      lines: lines(2, 1),
      more: false,
      pending: NO_PENDING,
    };
    const shown = listReducer(start, {
      type: "tail",
      lines: lines(3),
      show: true,
    });
    expect(bodies(shown.lines)).toEqual(["line 3", "line 2", "line 1"]);
    const held = listReducer(shown, {
      type: "tail",
      lines: lines(4),
      show: false,
    });
    expect(held.lines).toBe(shown.lines);
    expect(held.pending.count).toBe(1);
    // Back at the top with a line waiting: the next still waits behind it.
    const still = listReducer(held, {
      type: "tail",
      lines: lines(5),
      show: true,
    });
    expect(still.lines).toBe(shown.lines);
    expect(still.pending.count).toBe(2);
    const caught = listReducer(still, { type: "catchUp" });
    expect(bodies(caught.lines)).toEqual([
      "line 5",
      "line 4",
      "line 3",
      "line 2",
      "line 1",
    ]);
    expect(caught.pending).toBe(NO_PENDING);
    const older = listReducer(
      { ...caught, more: true },
      { type: "older", lines: lines(1, 0), more: false },
    );
    expect(bodies(older.lines).slice(-2)).toEqual(["line 1", "line 0"]);
    expect(older.more).toBe(false);
    expect(appendOlder(lines(1), lines(1, 0)).length).toBe(2);
  });

  it("marks the list as having older lines once the tail lets some go", () => {
    const full = lines(
      ...Array.from({ length: LIST_MAX }, (_, i) => LIST_MAX - i),
    );
    const s = listReducer(
      { lines: full, more: false, pending: NO_PENDING },
      { type: "tail", lines: lines(LIST_MAX + 1), show: true },
    );
    expect(s.lines.length).toBe(LIST_MAX);
    expect(s.lines[0].body).toBe(`line ${LIST_MAX + 1}`);
    expect(s.more).toBe(true);
    expect(PENDING_MAX).toBeGreaterThan(0);
  });
});

describe("the volume chart's zoom", () => {
  const z = { from: T, bucketMs: 60_000, buckets: 60 };

  it("opens the whole buckets dragged across, either way round", () => {
    expect(zoomWindow({ ...z, start: 10.4, end: 12.2 })).toEqual({
      from: T + 10 * 60_000,
      to: T + 13 * 60_000,
    });
    expect(zoomWindow({ ...z, start: 12.2, end: 10.4 })).toEqual({
      from: T + 10 * 60_000,
      to: T + 13 * 60_000,
    });
  });

  it("opens at least one bucket, inside the chart", () => {
    expect(zoomWindow({ ...z, start: 5, end: 5 })).toEqual({
      from: T + 5 * 60_000,
      to: T + 6 * 60_000,
    });
    expect(zoomWindow({ ...z, start: 60, end: 70 })).toEqual({
      from: T + 59 * 60_000,
      to: T + 60 * 60_000,
    });
    expect(zoomWindow({ ...z, start: -3, end: 0.5 })).toEqual({
      from: T,
      to: T + 60_000,
    });
  });

  it("zooms out to twice the window about its middle, never past now or 31 days", () => {
    expect(zoomOut({ from: T, to: T + 60_000 }, T + 3_600_000)).toEqual({
      from: T - 30_000,
      to: T + 90_000,
    });
    expect(zoomOut({ from: T - 60_000, to: T }, T)).toEqual({
      from: T - 120_000,
      to: T,
    });
    const day = 24 * 3_600_000;
    const wide = zoomOut({ from: T - 20 * day, to: T }, T);
    expect(wide.to - wide.from).toBe(31 * day);
  });
});

describe("line times", () => {
  it("reads a line's time to the millisecond and writes it in the zone", () => {
    const ms = msOf("2026-10-08T12:00:05.123456789Z");
    expect(ms).toBe(T + 5_123);
    expect(formatLogTime(ms, "UTC", T)).toBe("12:00:05.123");
    expect(formatLogTime(ms, "Europe/Copenhagen", T)).toBe("14:00:05.123");
    expect(formatLogTime(ms - 86_400_000, "UTC", T)).toBe("7 Oct 12:00:05.123");
  });
});

describe("the page's addresses", () => {
  it("keeps the rest of the address and drops a saved view's id", () => {
    expect(
      areaHref(
        "/app/logs",
        { q: "timeout", apps: "a,b", view: "v1" },
        { tab: "patterns" },
      ),
    ).toBe("/app/logs?q=timeout&apps=a%2Cb&tab=patterns");
    expect(areaHref("/app/logs", { q: "timeout" }, { q: null })).toBe(
      "/app/logs",
    );
  });

  it("drops a window for a range and a range for a window", () => {
    expect(
      areaHref("/app/logs", { from: "1", to: "2", q: "x" }, { range: "1h" }),
    ).toBe("/app/logs?q=x&range=1h");
    expect(areaHref("/app/logs", { range: "7d" }, { from: "1", to: "2" })).toBe(
      "/app/logs?from=1&to=2",
    );
  });

  it("stays at the address it is given: a project's Logs", () => {
    expect(
      areaHref(
        "/app/projects/p1/logs",
        { q: "timeout", range: "7d" },
        { apps: "a1" },
      ),
    ).toBe("/app/projects/p1/logs?q=timeout&range=7d&apps=a1");
    expect(
      areaHref("/app/projects/p1/logs", { apps: "a1,a2" }, { apps: null }),
    ).toBe("/app/projects/p1/logs");
  });

  it("sums the apps' lines by project, most first, an app without one alone", () => {
    const projects: Record<string, string> = { a1: "p1", a2: "p2", a3: "p1" };
    expect(
      projectCounts(
        [
          { appId: "a1", count: 5 },
          { appId: "a2", count: 9 },
          { appId: "a3", count: 6 },
          { appId: "a4", count: 2 },
        ],
        (id) => projects[id],
      ),
    ).toEqual([
      { projectId: "p1", appId: null, count: 11 },
      { projectId: "p2", appId: null, count: 9 },
      { projectId: null, appId: "a4", count: 2 },
    ]);
    expect(projectCounts([], () => null)).toEqual([]);
  });

  it("offers a facet value only when the search box can say it", () => {
    expect(facetTerm("http.status_code", "500")).toBe("http.status_code:500");
    expect(facetTerm("user.name", "Ada Lovelace")).toBe(
      'user.name:"Ada Lovelace"',
    );
    expect(facetTerm("route", "*")).toBe('route:"*"');
    expect(facetTerm("route", "/api/cart")).toBe("route:/api/cart");
    expect(facetTerm("ratio", ">5")).toBe('ratio:">5"');
    expect(facetTerm("route", "")).toBe('route:""');
    // Keys it cannot name, or reads as something else.
    expect(facetTerm("user id", "1")).toBeNull();
    expect(facetTerm("9lives", "1")).toBeNull();
    expect(facetTerm("level", "x")).toBeNull();
    expect(facetTerm("has", "x")).toBeNull();
    expect(facetTerm("service", "api")).toBeNull();
    // A value with a double quote does not read back as itself.
    expect(facetTerm("msg", 'say "hi"')).toBeNull();
    // The columns: level by its range, service and environment.
    expect(facetTerm("level", "warning", true)).toBe("level:warning");
    expect(facetTerm("service", "api", true)).toBe("service:api");
    expect(facetTerm("service", "", true)).toBe('service:""');
    expect(facetTerm("env", "staging eu", true)).toBe('env:"staging eu"');
    expect(facetTerm("env", 'a"b', true)).toBeNull();
  });
});

describe("live tail's status, as a screen reader hears it", () => {
  it("says what waits, that it is paused, and any problem", () => {
    expect(tailSaid({ pending: 0, mode: "showing", problem: null })).toBe("");
    expect(tailSaid({ pending: 0, mode: "held", problem: null })).toBe(
      "Paused",
    );
    expect(tailSaid({ pending: 1, mode: "held", problem: null })).toBe(
      "1 new line",
    );
    expect(
      tailSaid({ pending: 1200, mode: "held", problem: "Logs are away." }),
    ).toBe("1,200 new lines. Logs are away.");
    expect(tailSaid({ pending: 0, mode: "off", problem: "Too broad." })).toBe(
      "Too broad.",
    );
  });
});

describe("the chart from the keyboard", () => {
  it("starts at the newest bucket, moves, widens with Shift and stays inside", () => {
    let k = chartKey(null, "ArrowLeft", false, 10);
    expect(k).toEqual({ pick: { a: 9, b: 9 }, zoom: false, handled: true });
    k = chartKey(k.pick, "ArrowLeft", false, 10);
    expect(k.pick).toEqual({ a: 8, b: 8 });
    k = chartKey(k.pick, "ArrowLeft", true, 10);
    k = chartKey(k.pick, "ArrowLeft", true, 10);
    expect(k.pick).toEqual({ a: 8, b: 6 });
    expect(chartKey(k.pick, "Home", true, 10).pick).toEqual({ a: 8, b: 0 });
    expect(chartKey({ a: 0, b: 0 }, "ArrowLeft", false, 10).pick).toEqual({
      a: 0,
      b: 0,
    });
    expect(chartKey({ a: 9, b: 9 }, "ArrowRight", false, 10).pick).toEqual({
      a: 9,
      b: 9,
    });
    expect(chartKey({ a: 3, b: 3 }, "End", false, 10).pick).toEqual({
      a: 9,
      b: 9,
    });
  });

  it("opens the pick on Enter, lets go on Escape, and leaves other keys alone", () => {
    expect(chartKey({ a: 8, b: 6 }, "Enter", false, 10)).toEqual({
      pick: { a: 8, b: 6 },
      zoom: true,
      handled: true,
    });
    expect(chartKey(null, "Enter", false, 10).pick).toEqual({ a: 9, b: 9 });
    expect(chartKey({ a: 1, b: 1 }, "Escape", false, 10)).toEqual({
      pick: null,
      zoom: false,
      handled: true,
    });
    expect(chartKey(null, "Escape", false, 10).handled).toBe(false);
    expect(chartKey({ a: 1, b: 1 }, "Tab", false, 10)).toEqual({
      pick: { a: 1, b: 1 },
      zoom: false,
      handled: false,
    });
  });
});
