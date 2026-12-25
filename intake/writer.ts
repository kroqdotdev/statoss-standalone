import { randomUUID } from "node:crypto";
import type { Store } from "./clickhouse.ts";

/**
 * Rows wait in memory and go to ClickHouse in batches: once a second, or
 * as soon as a table has a full batch (5,000 rows or 16 MiB, so an insert
 * stays quick). A failed insert is tried again after a wait that doubles
 * each time. All tables share one budget of bytes, the rows being sent
 * included; past it, and past 100,000 rows in a table, the oldest waiting
 * rows are dropped and counted. Nobody waits on an insert: SDKs have their
 * answer by then. A failed batch is tried again as it was, with the same
 * deduplication token, so a table that keeps tokens (errors.logs) stores
 * it once even when ClickHouse wrote it and the answer was lost.
 */

/** One waiting row, with what to count it as if it is dropped. */
export interface Entry {
  line: string;
  app: number;
  category: string;
}

interface Row extends Entry {
  /** The line's UTF-8 size, which bounds what it holds in memory. */
  bytes: number;
}

export interface WriterOptions {
  batch?: number;
  batchBytes?: number;
  maxRows?: number;
  maxBytes?: number;
  firstWait?: number;
  maxWait?: number;
  /** Called with rows dropped to keep under the caps. */
  onDrop?: (table: string, dropped: Entry[]) => void;
  log?: (message: string) => void;
  now?: () => number;
}

interface Queue {
  rows: Row[];
  /** Bytes of the rows waiting, not those being sent. */
  bytes: number;
  sending: Row[] | null;
  inflight: Promise<void> | null;
  retryAt: number;
  wait: number;
  /**
   * Rows at the front of `rows` that failed together, tried again as one
   * batch under the same token; 0 while that batch is being sent.
   */
  head: number;
  /** That batch's deduplication token. */
  token: string;
}

/**
 * The bytes all waiting rows may hold. With a 448 MB heap (Dockerfile) it
 * leaves room for the request being read, the source maps
 * (symbolicate.ts) and the inserts' own copies (at most 16 MiB a table).
 */
export const WRITER_BUDGET = 128 * 1024 * 1024;

export class Writer {
  private store: Store;
  private queues = new Map<string, Queue>();
  private batch: number;
  private batchBytes: number;
  private maxRows: number;
  private maxBytes: number;
  private firstWait: number;
  private maxWait: number;
  private onDrop: (table: string, dropped: Entry[]) => void;
  private log: (message: string) => void;
  private now: () => number;
  /** Bytes of every row not yet written, being sent or not. */
  bytes = 0;
  /** Rows dropped for room, and rows ClickHouse would not take, per table. */
  dropped = new Map<string, number>();
  refused = new Map<string, number>();
  written = new Map<string, number>();

  constructor(store: Store, options: WriterOptions = {}) {
    this.store = store;
    this.batch = options.batch ?? 5_000;
    this.batchBytes = options.batchBytes ?? 16 * 1024 * 1024;
    this.maxRows = options.maxRows ?? 100_000;
    this.maxBytes = options.maxBytes ?? WRITER_BUDGET;
    this.firstWait = options.firstWait ?? 1_000;
    this.maxWait = options.maxWait ?? 60_000;
    this.onDrop = options.onDrop ?? (() => {});
    this.log = options.log ?? (() => {});
    this.now = options.now ?? Date.now;
  }

  push(table: string, entry: Entry): void {
    const q = this.queue(table);
    const row: Row = { ...entry, bytes: Buffer.byteLength(entry.line) };
    q.rows.push(row);
    q.bytes += row.bytes;
    this.bytes += row.bytes;
    this.cap();
    if (this.full(q) && !q.inflight && this.now() >= q.retryAt)
      void this.send(table);
  }

  /** Sends what each table has, unless it is sending or waiting to retry. */
  tick(): void {
    const now = this.now();
    for (const [table, q] of this.queues)
      if (q.rows.length && !q.inflight && now >= q.retryAt)
        void this.send(table);
  }

  /** Rows not yet in ClickHouse, sending ones included. */
  get waiting(): number {
    let n = 0;
    for (const q of this.queues.values())
      n += q.rows.length + (q.sending?.length ?? 0);
    return n;
  }

  waitingIn(table: string): number {
    const q = this.queues.get(table);
    return q ? q.rows.length + (q.sending?.length ?? 0) : 0;
  }

  /**
   * Sends everything, retrying without the usual waits, until nothing is
   * left or `deadline` passes. True when everything went.
   */
  async drain(deadline: number): Promise<boolean> {
    while (this.waiting > 0 && this.now() < deadline) {
      const before = this.waiting;
      await Promise.all([...this.queues.keys()].map((t) => this.send(t)));
      if (this.waiting >= before)
        await new Promise((r) =>
          setTimeout(r, Math.max(0, Math.min(1_000, deadline - this.now()))),
        );
    }
    return this.waiting === 0;
  }

  private full(q: Queue): boolean {
    return q.rows.length >= this.batch || q.bytes >= this.batchBytes;
  }

  private queue(table: string): Queue {
    let q = this.queues.get(table);
    if (!q) {
      q = {
        rows: [],
        bytes: 0,
        sending: null,
        inflight: null,
        retryAt: 0,
        wait: 0,
        head: 0,
        token: "",
      };
      this.queues.set(table, q);
    }
    return q;
  }

  private drop(table: string, q: Queue, n: number): void {
    // Rows dropped from the failed batch at the front leave the rest of it
    // under its token: if ClickHouse wrote the batch and the answer was
    // lost, the rest is still kept once.
    q.head = Math.max(0, q.head - n);
    const gone = q.rows.splice(0, n);
    for (const r of gone) {
      q.bytes -= r.bytes;
      this.bytes -= r.bytes;
    }
    this.dropped.set(table, (this.dropped.get(table) ?? 0) + n);
    this.onDrop(
      table,
      gone.map(({ line, app, category }) => ({ line, app, category })),
    );
  }

  /**
   * Each table's rows, then the shared bytes: past the budget, the table
   * holding the most waiting bytes loses its oldest rows first. Rows being
   * sent count but cannot be dropped.
   */
  private cap(): void {
    for (const [table, q] of this.queues) {
      const over = q.rows.length + (q.sending?.length ?? 0) - this.maxRows;
      if (over > 0) this.drop(table, q, Math.min(over, q.rows.length));
    }
    while (this.bytes > this.maxBytes) {
      let table = "";
      let q: Queue | undefined;
      for (const [t, x] of this.queues)
        if (x.rows.length && (!q || x.bytes > q.bytes)) {
          table = t;
          q = x;
        }
      if (!q) return;
      let n = 0;
      let freed = 0;
      while (n < q.rows.length && this.bytes - freed > this.maxBytes) {
        freed += q.rows[n].bytes;
        n++;
      }
      this.drop(table, q, n);
    }
  }

  /**
   * The failed batch again, else up to `batch` rows and `batchBytes`, and
   * always at least one row, under a new token.
   */
  private take(q: Queue): Row[] {
    let n = 0;
    let bytes = 0;
    if (q.head > 0) {
      n = Math.min(q.head, q.rows.length);
      for (let i = 0; i < n; i++) bytes += q.rows[i].bytes;
      q.bytes -= bytes;
      // Out of `rows` while it is sent, so drops meanwhile leave it alone;
      // set again if it fails.
      q.head = 0;
      return q.rows.splice(0, n);
    }
    q.token = randomUUID();
    while (
      n < q.rows.length &&
      n < this.batch &&
      (n === 0 || bytes + q.rows[n].bytes <= this.batchBytes)
    ) {
      bytes += q.rows[n].bytes;
      n++;
    }
    q.bytes -= bytes;
    return q.rows.splice(0, n);
  }

  private send(table: string): Promise<void> {
    const q = this.queue(table);
    if (q.inflight) return q.inflight;
    if (!q.rows.length) return Promise.resolve();
    const batch = this.take(q);
    q.sending = batch;
    q.inflight = (async () => {
      let ok = false;
      try {
        const result = await this.store.insert(
          table,
          batch.map((e) => e.line),
          q.token,
        );
        ok = true;
        const written = result.written ?? batch.length;
        this.written.set(table, (this.written.get(table) ?? 0) + written);
        if (written < batch.length) {
          const refused = batch.length - written;
          this.refused.set(table, (this.refused.get(table) ?? 0) + refused);
          this.log(
            `${table}: ClickHouse refused ${refused} of ${batch.length} rows`,
          );
        }
        if (q.wait) this.log(`${table}: writing again`);
        q.head = 0;
        q.wait = 0;
        q.retryAt = 0;
      } catch (e) {
        q.rows.unshift(...batch);
        for (const r of batch) q.bytes += r.bytes;
        q.head = batch.length;
        q.wait = q.wait ? Math.min(q.wait * 2, this.maxWait) : this.firstWait;
        q.retryAt = this.now() + q.wait;
        const why = e instanceof Error ? e.message : "error";
        this.log(
          `${table}: ${why}; ${q.rows.length} rows waiting, next try in ${q.wait / 1000} s`,
        );
      } finally {
        q.sending = null;
        q.inflight = null;
      }
      if (ok) for (const r of batch) this.bytes -= r.bytes;
      this.cap();
      // A backlog goes out batch after batch, not one a second.
      if (this.full(q) && this.now() >= q.retryAt) void this.send(table);
    })();
    return q.inflight;
  }
}
