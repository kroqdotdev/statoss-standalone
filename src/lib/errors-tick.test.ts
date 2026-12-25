import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import type { Db } from "@/db";
import type { ChClient } from "./clickhouse";
import {
  createErrorsTick,
  ERRORS_BACKOFF_MAX_MS,
  errorsBackoff,
  failureOf,
  type ErrorsSteps,
} from "./errors-tick";

const T = Date.UTC(2026, 10, 9, 12);
const TICK = 5_000;
/** ClickHouse's clock runs this far ahead of the box's. */
const AHEAD = 3_000;

const db = {} as Db;
const ch = {} as ChClient;

/** The steps, each counting its calls; a step can be told to wait or fail. */
function setup() {
  let clock = T;
  const calls = {
    clock: 0,
    pushKeys: [] as number[],
    pull: [] as Array<[number, number]>,
    reread: 0,
    volume: [] as Array<[number, number]>,
    logs: [] as Array<[number, number]>,
  };
  const how = {
    asked: false,
    pull: null as Error | null,
    push: null as Error | null,
    logs: null as Promise<void> | null,
    volume: null as Promise<void> | null,
    reread: null as Promise<void> | null,
  };
  const steps: ErrorsSteps = {
    clock: async (_ch, now) => {
      calls.clock++;
      return now + AHEAD;
    },
    takeKeyPush: () => {
      const asked = how.asked;
      how.asked = false;
      return asked;
    },
    pushKeys: async (_ch, _db, now) => {
      calls.pushKeys.push(now);
      if (how.push) throw how.push;
    },
    pull: async (_ch, _db, now, chNow) => {
      calls.pull.push([now, chNow]);
      if (how.pull) throw how.pull;
    },
    reread: async () => {
      calls.reread++;
      await how.reread;
    },
    volume: async (_ch, _db, now, chNow) => {
      calls.volume.push([now, chNow]);
      await how.volume;
    },
    logs: async (_ch, _db, now, chNow) => {
      calls.logs.push([now, chNow]);
      await how.logs;
    },
  };
  let active = true;
  let client: ChClient | null = ch;
  const tick = createErrorsTick(db, {
    tickMs: TICK,
    volumeMs: 60_000,
    logAlertsMs: 60_000,
    ch: () => client,
    active: () => active,
    now: () => clock,
    steps,
  });
  /** One tick at `at`, then lets what it started settle. */
  const run = async (at: number) => {
    clock = at;
    tick();
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };
  return {
    calls,
    how,
    run,
    off: () => (active = false),
    noClient: () => (client = null),
  };
}

let error: MockInstance<typeof console.error>;

beforeEach(() => {
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  error.mockRestore();
});

describe("errorsBackoff", () => {
  it("starts at the tick, doubles, and stops at a minute", () => {
    expect(
      [0, 1, 2, 3, 4, 5, 6, 20].map((n) => errorsBackoff(n, TICK)),
    ).toEqual([0, 5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
    expect(ERRORS_BACKOFF_MAX_MS).toBe(60_000);
  });
});

describe("the errors tick", () => {
  it("pushes the keys, pulls by ClickHouse's clock, and rereads", async () => {
    const t = setup();
    await t.run(T);
    expect(t.calls.pushKeys).toEqual([T]);
    expect(t.calls.pull).toEqual([[T, T + AHEAD]]);
    expect(t.calls.reread).toBe(1);
    // The next tick pulls again, without pushing the keys again.
    await t.run(T + TICK);
    expect(t.calls.pull).toHaveLength(2);
    expect(t.calls.pushKeys).toEqual([T]);
    // A push is asked for: it goes at once; else every minute.
    t.how.asked = true;
    await t.run(T + 2 * TICK);
    expect(t.calls.pushKeys).toEqual([T, T + 2 * TICK]);
    await t.run(T + 60_000 + 2 * TICK);
    expect(t.calls.pushKeys).toHaveLength(3);
  });

  it("reads the issue volume and the log alerts once a minute each, by ClickHouse's clock", async () => {
    const t = setup();
    for (let n = 0; n < 13; n++) await t.run(T + n * TICK);
    expect(t.calls.volume).toEqual([
      [T, T + AHEAD],
      [T + 60_000, T + 60_000 + AHEAD],
    ]);
    expect(t.calls.logs).toEqual(t.calls.volume);
  });

  it("does nothing off the writer, or without a ClickHouse", async () => {
    const t = setup();
    t.noClient();
    await t.run(T);
    t.off();
    await t.run(T + TICK);
    expect(t.calls.clock).toBe(0);
    expect(t.calls.pull).toEqual([]);
  });

  it("keeps the pull's cadence while a log check or a volume check is slow", async () => {
    const t = setup();
    let release: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.how.logs = slow;
    t.how.volume = slow;
    for (let n = 0; n < 12; n++) await t.run(T + n * TICK);
    // Twelve pulls, though both checks have not finished the first time.
    expect(t.calls.pull).toHaveLength(12);
    expect(t.calls.logs).toHaveLength(1);
    expect(t.calls.volume).toHaveLength(1);
    // Once they finish, the next is due at once, being long past a minute.
    release();
    await t.run(T + 12 * TICK);
    await t.run(T + 13 * TICK);
    expect(t.calls.logs).toHaveLength(2);
    expect(t.calls.volume).toHaveLength(2);
    expect(t.calls.pull).toHaveLength(14);
  });

  it("does not start a pull while one is running", async () => {
    const t = setup();
    let release: () => void = () => {};
    t.how.reread = new Promise<void>((resolve) => {
      release = resolve;
    });
    await t.run(T);
    await t.run(T + TICK);
    expect(t.calls.pull).toHaveLength(1);
    release();
    await t.run(T + 2 * TICK);
    await t.run(T + 3 * TICK);
    expect(t.calls.pull).toHaveLength(2);
  });

  it("backs off when the pull fails, 5 s doubling to 60 s, logs once an attempt, and resets on success", async () => {
    const t = setup();
    t.how.pull = new Error("ClickHouse is away");
    const tried: number[] = [];
    // A tick every 5 seconds for five minutes.
    for (let at = 0; at <= 300_000; at += TICK) {
      const before = t.calls.pull.length;
      await t.run(T + at);
      if (t.calls.pull.length > before) tried.push(at);
    }
    // 0, then 5 s, 10 s, 20 s, 40 s later, then every minute.
    expect(tried).toEqual([
      0, 5_000, 15_000, 35_000, 75_000, 135_000, 195_000, 255_000,
    ]);
    // One log line an attempt, not one every tick.
    const logged = error.mock.calls.filter((c) =>
      String(c[0]).includes("errors sync failed"),
    );
    expect(logged).toHaveLength(tried.length);
    expect(String(logged[1][0])).toContain("2 in a row, next try in 10 s");
    expect(String(logged.at(-1)![0])).toContain("next try in 60 s");
    // Success: the next tick after the wait pulls, then every tick does.
    t.how.pull = null;
    await t.run(T + 315_000);
    await t.run(T + 320_000);
    await t.run(T + 325_000);
    expect(t.calls.pull.slice(-3).map(([now]) => now)).toEqual([
      T + 315_000,
      T + 320_000,
      T + 325_000,
    ]);
  });

  it("holds the volume and log reads while ClickHouse does not answer, and runs them once it pulls again", async () => {
    const t = setup();
    t.how.pull = new DOMException(
      "The operation was aborted due to timeout",
      "TimeoutError",
    ) as unknown as Error;
    // The first tick starts all three, before the pull has failed.
    await t.run(T);
    expect(t.calls.volume).toHaveLength(1);
    expect(t.calls.logs).toHaveLength(1);
    // Five minutes of failed pulls: no volume or log read is tried.
    for (let at = TICK; at <= 300_000; at += TICK) await t.run(T + at);
    expect(t.calls.volume).toHaveLength(1);
    expect(t.calls.logs).toHaveLength(1);
    expect(
      error.mock.calls.filter((c) => /volume|log alerts/.test(String(c[0]))),
    ).toEqual([]);
    // The pull succeeds; the tick after it reads both, being long due.
    t.how.pull = null;
    await t.run(T + 315_000);
    await t.run(T + 320_000);
    expect(t.calls.volume).toHaveLength(2);
    expect(t.calls.logs).toHaveLength(2);
  });

  it("keeps reading the volume and the log alerts when the pull fails for another reason", async () => {
    const t = setup();
    t.how.pull = new Error("no such column: own_level");
    for (let at = 0; at <= 120_000; at += TICK) await t.run(T + at);
    expect(t.calls.volume.map(([now]) => now)).toEqual([
      T,
      T + 60_000,
      T + 120_000,
    ]);
    expect(t.calls.logs).toEqual(t.calls.volume);
  });

  it("logs a ClickHouse that did not answer in one line, and anything else whole", () => {
    const timeout = new DOMException(
      "The operation was aborted due to timeout",
      "TimeoutError",
    );
    expect(failureOf(timeout)).toBe("The operation was aborted due to timeout");
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      }),
    });
    expect(failureOf(refused)).toBe("fetch failed, ECONNREFUSED");
    const bug = new Error("no such column: own_level");
    expect(failureOf(bug)).toBe(bug);
  });

  it("keeps an ask whose push failed, and pushes it once it may", async () => {
    const t = setup();
    await t.run(T);
    t.how.asked = true;
    t.how.push = new Error("insert refused");
    await t.run(T + TICK);
    expect(t.calls.pushKeys).toEqual([T, T + TICK]);
    // A refused push holds up nobody's issues: the pull and re-read run.
    expect(t.calls.pull).toHaveLength(2);
    expect(t.calls.reread).toBe(2);
    // Past its backoff and well inside the minute, with no new ask.
    t.how.push = null;
    await t.run(T + 2 * TICK);
    expect(t.calls.pushKeys).toEqual([T, T + TICK, T + 2 * TICK]);
    // Pushed: nothing held.
    await t.run(T + 3 * TICK);
    expect(t.calls.pushKeys).toHaveLength(3);
    // Not asked for: nothing kept.
    const u = setup();
    await u.run(T);
    u.how.push = new Error("insert refused");
    await u.run(T + TICK);
    u.how.push = null;
    await u.run(T + 2 * TICK);
    expect(u.calls.pushKeys).toEqual([T]);
  });

  it("backs the key push off on its own, keeping the ask, and pushes again once it may", async () => {
    const t = setup();
    t.how.push = new Error("Unknown column logs_month_bytes");
    await t.run(T);
    expect(t.calls.pushKeys).toEqual([T]);
    expect(error).toHaveBeenCalledTimes(1);
    // The next tick is inside the push's backoff: no push, the ask kept,
    // and the pull goes on.
    t.how.asked = true;
    await t.run(T + 2_000);
    expect(t.calls.pushKeys).toEqual([T]);
    expect(t.calls.pull).toHaveLength(2);
    // Past it, and the box caught up: the push goes through.
    t.how.push = null;
    t.how.asked = true;
    await t.run(T + 2 * TICK);
    expect(t.calls.pushKeys).toEqual([T, T + 2 * TICK]);
  });

  it("backs the whole sync off when ClickHouse does not answer the push", async () => {
    const t = setup();
    t.how.push = new TypeError("fetch failed");
    await t.run(T);
    expect(t.calls.pull).toEqual([]);
  });
});
