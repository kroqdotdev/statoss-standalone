import { describe, expect, it } from "vitest";
import type { InsertResult, Row, Store } from "./clickhouse.ts";
import { MemoryStore } from "./fixtures/helpers.ts";
import { Outcomes } from "./outcomes.ts";
import { type Entry, Writer } from "./writer.ts";

const entry = (n: number, app = 7): Entry => ({
  line: JSON.stringify({ n }),
  app,
  category: "error",
});

const settle = () => new Promise((r) => setTimeout(r, 0));

/** An insert that waits until the test lets it finish. */
class GatedStore implements Store {
  calls: string[][] = [];
  private release: (() => void)[] = [];
  async select(): Promise<Row[]> {
    return [];
  }
  async insert(_table: string, lines: string[]): Promise<InsertResult> {
    this.calls.push(lines);
    await new Promise<void>((r) => this.release.push(r));
    return { written: lines.length };
  }
  finish(): void {
    for (const r of this.release.splice(0)) r();
  }
}

describe("Writer", () => {
  it("sends what waits on each tick, one insert per table", async () => {
    const store = new MemoryStore();
    const w = new Writer(store);
    w.push("errors.events", entry(1));
    w.push("errors.events", entry(2));
    w.push("errors.outcomes", entry(3));
    expect(store.inserted.size).toBe(0);
    w.tick();
    await settle();
    expect(store.lines("errors.events")).toEqual([{ n: 1 }, { n: 2 }]);
    expect(store.lines("errors.outcomes")).toEqual([{ n: 3 }]);
    expect(w.waiting).toBe(0);
  });

  it("sends a full batch at once, without waiting for the tick", async () => {
    const store = new MemoryStore();
    const w = new Writer(store, { batch: 3 });
    for (let i = 0; i < 7; i++) w.push("t", entry(i));
    await settle();
    await settle();
    // Two full batches went; the last row waits for the tick.
    expect(store.lines("t")).toHaveLength(6);
    expect(w.waiting).toBe(1);
  });

  it("keeps one insert per table in flight", async () => {
    const store = new GatedStore();
    const w = new Writer(store);
    w.push("t", entry(1));
    w.tick();
    w.push("t", entry(2));
    w.tick();
    expect(store.calls).toHaveLength(1);
    expect(w.waiting).toBe(2);
    store.finish();
    await settle();
    w.tick();
    expect(store.calls).toHaveLength(2);
    store.finish();
  });

  it("retries a failed insert with a doubling wait, in order", async () => {
    const store = new MemoryStore();
    store.fail = 3;
    let now = 0;
    const log: string[] = [];
    const w = new Writer(store, {
      now: () => now,
      log: (m) => log.push(m),
      firstWait: 1000,
      maxWait: 3000,
    });
    w.push("t", entry(1));
    w.tick();
    await settle();
    expect(log.at(-1)).toMatch(/1 rows waiting, next try in 1 s/);
    w.push("t", entry(2));
    now = 999;
    w.tick();
    await settle();
    expect(store.fail).toBe(2);
    now = 1000;
    w.tick();
    await settle();
    expect(log.at(-1)).toMatch(/next try in 2 s/);
    now = 3000;
    w.tick();
    await settle();
    expect(log.at(-1)).toMatch(/next try in 3 s/);
    now = 6000;
    w.tick();
    await settle();
    // The failed batch goes again as it was; what came since, after it.
    expect(store.lines("t")).toEqual([{ n: 1 }]);
    expect(log.at(-1)).toBe("t: writing again");
    w.tick();
    await settle();
    expect(store.lines("t")).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("sends a failed batch again with the same deduplication token", async () => {
    const tokens: (string | undefined)[] = [];
    const sent: string[][] = [];
    let fail = 2;
    const store: Store = {
      select: async () => [],
      insert: async (_table, lines, token) => {
        tokens.push(token);
        sent.push(lines);
        if (fail-- > 0)
          throw new Error("clickhouse unreachable (TimeoutError)");
        return { written: lines.length };
      },
    };
    let now = 0;
    const w = new Writer(store, { now: () => now, firstWait: 10 });
    w.push("t", entry(1));
    w.tick();
    await settle();
    w.push("t", entry(2));
    now = 100;
    w.tick();
    await settle();
    now = 200;
    w.tick();
    await settle();
    w.tick();
    await settle();
    expect(sent).toEqual([['{"n":1}'], ['{"n":1}'], ['{"n":1}'], ['{"n":2}']]);
    expect(tokens[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(tokens[1]).toBe(tokens[0]);
    expect(tokens[2]).toBe(tokens[0]);
    expect(tokens[3]).not.toBe(tokens[0]);
  });

  it("keeps a failed batch's token for the rows left when some are dropped", async () => {
    const sent: { lines: string[]; token?: string }[] = [];
    let fail = 1;
    const store: Store = {
      select: async () => [],
      insert: async (_table, lines, token) => {
        sent.push({ lines, token });
        if (fail-- > 0)
          throw new Error("clickhouse unreachable (TimeoutError)");
        return { written: lines.length };
      },
    };
    let now = 0;
    const w = new Writer(store, { now: () => now, firstWait: 10, maxRows: 4 });
    for (const n of [1, 2, 3]) w.push("t", entry(n));
    w.tick();
    await settle();
    // Past the cap: the oldest row, the failed batch's first, goes.
    w.push("t", entry(4));
    w.push("t", entry(5));
    expect(w.dropped.get("t")).toBe(1);
    now = 100;
    w.tick();
    await settle();
    w.tick();
    await settle();
    expect(sent.map((s) => s.lines.map((l) => JSON.parse(l).n))).toEqual([
      [1, 2, 3],
      [2, 3],
      [4, 5],
    ]);
    expect(sent[1].token).toBe(sent[0].token);
    expect(sent[2].token).not.toBe(sent[0].token);
  });

  it("leaves a batch being sent again alone when rows are dropped meanwhile", async () => {
    const sent: { lines: string[]; token?: string }[] = [];
    let fail = 2;
    let release: () => void = () => {};
    const store: Store = {
      select: async () => [],
      insert: async (_table, lines, token) => {
        sent.push({ lines, token });
        if (sent.length === 2) await new Promise<void>((r) => (release = r));
        if (fail-- > 0)
          throw new Error("clickhouse unreachable (TimeoutError)");
        return { written: lines.length };
      },
    };
    let now = 0;
    const w = new Writer(store, { now: () => now, firstWait: 10, maxRows: 4 });
    for (const n of [1, 2]) w.push("t", entry(n));
    w.tick();
    await settle();
    now = 100;
    // The retry is under way; rows pushed meanwhile push the newest out.
    w.tick();
    await settle();
    for (const n of [3, 4, 5]) w.push("t", entry(n));
    expect(w.dropped.get("t")).toBe(1);
    release();
    await settle();
    now = 1000;
    w.tick();
    await settle();
    expect(sent.map((s) => s.lines.map((l) => JSON.parse(l).n))).toEqual([
      [1, 2],
      [1, 2],
      [1, 2],
    ]);
    expect(new Set(sent.map((s) => s.token)).size).toBe(1);
  });

  it("drops the oldest rows past the cap and counts them", async () => {
    const store = new MemoryStore();
    store.fail = 1;
    const dropped: Entry[] = [];
    const w = new Writer(store, {
      maxRows: 5,
      onDrop: (_t, gone) => dropped.push(...gone),
    });
    for (let i = 0; i < 8; i++) w.push("t", entry(i));
    expect(dropped.map((e) => JSON.parse(e.line).n)).toEqual([0, 1, 2]);
    expect(w.dropped.get("t")).toBe(3);
    expect(w.waiting).toBe(5);
  });

  it("drops by size too", () => {
    const w = new Writer(new MemoryStore(), { maxBytes: 30 });
    for (let i = 0; i < 5; i++)
      w.push("t", { line: "x".repeat(10), app: 1, category: "error" });
    expect(w.waiting).toBe(3);
  });

  it("counts bytes, not characters", () => {
    // Ten characters, thirty bytes.
    const w = new Writer(new MemoryStore(), { maxBytes: 60 });
    for (let i = 0; i < 3; i++)
      w.push("t", { line: "€".repeat(10), app: 1, category: "error" });
    expect(w.bytes).toBe(60);
    expect(w.waiting).toBe(2);
  });

  it("shares one budget across tables, the fullest losing its oldest", () => {
    const dropped: string[] = [];
    const w = new Writer(new MemoryStore(), {
      maxBytes: 100,
      onDrop: (t, gone) => dropped.push(...gone.map((e) => `${t} ${e.line}`)),
    });
    w.push("events", { line: "e1".padEnd(40), app: 1, category: "error" });
    w.push("events", { line: "e2".padEnd(40), app: 1, category: "error" });
    w.push("outcomes", { line: "o1".padEnd(10), app: 1, category: "error" });
    w.push("feedback", { line: "f1".padEnd(20), app: 1, category: "error" });
    expect(dropped.map((d) => d.trim())).toEqual(["events e1"]);
    expect(w.bytes).toBe(70);
    expect(w.waitingIn("outcomes")).toBe(1);
  });

  it("counts the rows being sent, which it cannot drop", async () => {
    const store = new GatedStore();
    const w = new Writer(store, { maxBytes: 100 });
    w.push("t", { line: "a".repeat(60), app: 1, category: "error" });
    w.tick();
    expect(store.calls).toHaveLength(1);
    w.push("t", { line: "b".repeat(30), app: 1, category: "error" });
    // 90 bytes, the 60 in flight among them: both stay.
    expect(w.bytes).toBe(90);
    w.push("t", { line: "c".repeat(30), app: 1, category: "error" });
    // Over: the oldest waiting row goes, not the one being sent.
    expect(w.bytes).toBe(90);
    expect(w.dropped.get("t")).toBe(1);
    store.finish();
    await settle();
    expect(w.bytes).toBe(30);
  });

  it("caps each insert at a byte size as well as a row count", async () => {
    const store = new MemoryStore();
    const sizes: number[] = [];
    const insert = store.insert.bind(store);
    store.insert = async (table, lines) => {
      sizes.push(lines.length);
      return insert(table, lines);
    };
    const w = new Writer(store, { batchBytes: 100 });
    for (let i = 0; i < 5; i++)
      w.push("t", { line: "x".repeat(40), app: 1, category: "error" });
    // 200 bytes waiting: the first 100-byte batch goes at once.
    await settle();
    w.tick();
    await settle();
    w.tick();
    await settle();
    expect(sizes).toEqual([2, 2, 1]);
    // A single row over the cap still goes, alone.
    w.push("u", { line: "y".repeat(500), app: 1, category: "error" });
    w.tick();
    await settle();
    expect(store.inserted.get("u")).toHaveLength(1);
  });

  it("counts rows ClickHouse would not take", async () => {
    const store: Store = {
      select: async () => [],
      insert: async () => ({ written: 1 }),
    };
    const log: string[] = [];
    const w = new Writer(store, { log: (m) => log.push(m) });
    w.push("t", entry(1));
    w.push("t", entry(2));
    w.tick();
    await settle();
    expect(w.refused.get("t")).toBe(1);
    expect(log).toEqual(["t: ClickHouse refused 1 of 2 rows"]);
  });

  it("drains everything for a stop, retrying without the waits", async () => {
    const store = new MemoryStore();
    store.fail = 2;
    const w = new Writer(store, { firstWait: 60_000 });
    for (let i = 0; i < 3; i++) w.push("t", entry(i));
    w.push("u", entry(9));
    expect(await w.drain(Date.now() + 5_000)).toBe(true);
    expect(store.lines("t")).toHaveLength(3);
    expect(store.lines("u")).toHaveLength(1);
  });

  it("gives up draining at the deadline", async () => {
    const store = new MemoryStore();
    store.fail = 1000;
    const w = new Writer(store);
    w.push("t", entry(1));
    expect(await w.drain(Date.now() + 50)).toBe(false);
    expect(w.waiting).toBe(1);
  });
});

describe("Outcomes", () => {
  it("adds up per app, minute, category, outcome and reason", () => {
    const o = new Outcomes();
    const t = Date.parse("2026-10-07T12:00:10Z");
    o.add(7, "error", "accepted", "", 1, t);
    o.add(7, "error", "accepted", "", 2, t + 30_000);
    o.add(7, "error", "rate_limited", "rate_limited", 1, t);
    o.add(7, "error", "accepted", "", 1, t + 60_000);
    o.add(8, "error", "accepted", "", 0, t);
    expect(o.take(t + 40_000)).toEqual([]);
    const rows = o.take(t + 60_000);
    expect(rows).toEqual([
      {
        app: 7,
        minute: t - 10_000,
        category: "error",
        outcome: "accepted",
        reason: "",
        quantity: 3,
      },
      {
        app: 7,
        minute: t - 10_000,
        category: "error",
        outcome: "rate_limited",
        reason: "rate_limited",
        quantity: 1,
      },
    ]);
    expect(o.take(t + 60_000, true)).toHaveLength(1);
    expect(o.take(t + 60_000, true)).toEqual([]);
  });
});
