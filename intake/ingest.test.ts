import { describe, expect, it } from "vitest";
import { parseEnvelope } from "./envelope.ts";
import type { StoredEvent } from "./event.ts";
import {
  APP_DEBUG_ID,
  MemoryFiles,
  MemoryStore,
  appKey,
  bundleFixture,
  thrownFrames,
  until,
} from "./fixtures/helpers.ts";
import {
  type Deps,
  MapQueue,
  type MapQueueOptions,
  ingestEnvelope,
  newStats,
} from "./ingest.ts";
import { Buckets, Quotas } from "./limits.ts";
import { Outcomes } from "./outcomes.ts";
import { TABLE } from "./rows.ts";
import { Symbolicator } from "./symbolicate.ts";
import { Writer } from "./writer.ts";

/**
 * Events with frames a source map covers, through ingest: answered at
 * once, written once mapped, and written as they came when they cannot
 * be.
 */

const NOW = Date.parse("2026-10-08T09:00:00Z");
const APP_JS = "/srv/app/dist/app.min.js";
const ORDERS_JS = "/srv/app/dist/orders.min.js";
const V1_ID = "11111111-1111-4111-8111-111111111111";
const V2_ID = "22222222-2222-4222-8222-222222222222";

function setup(files: MemoryFiles | null, options: MapQueueOptions = {}) {
  const store = new MemoryStore();
  const deps: Deps = {
    buckets: new Buckets(),
    quotas: new Quotas(),
    appQuotas: new Quotas(),
    writer: new Writer(store),
    outcomes: new Outcomes(),
    stats: newStats(),
    mapper: files
      ? new MapQueue(new Symbolicator(files), { log: () => {}, ...options })
      : undefined,
  };
  const send = (event: Record<string, unknown>, appNum = 7) =>
    ingestEnvelope(
      parseEnvelope(
        Buffer.from(`{}\n{"type":"event"}\n${JSON.stringify(event)}\n`),
      ),
      { key: appKey({ appNum }), received: NOW, clientIp: "" },
      deps,
    );
  /** Waits for the queue, then the writer, and gives the stored events. */
  const stored = async (): Promise<StoredEvent[]> => {
    if (deps.mapper) await until(() => deps.mapper!.size === 0);
    deps.writer.tick();
    await new Promise((r) => setTimeout(r, 0));
    return store
      .lines(TABLE.events)
      .map((row) => JSON.parse(row.body as string) as StoredEvent);
  };
  const outcomes = () =>
    deps.outcomes
      .take(NOW, true)
      .map((o) => [o.category, o.outcome, o.reason, o.quantity].join(" "));
  return { deps, send, stored, store, outcomes };
}

function appEvent(eventId?: string): Record<string, unknown> {
  const frames = thrownFrames(bundleFixture("app").code, APP_JS);
  return {
    ...(eventId ? { event_id: eventId } : {}),
    platform: "node",
    release: "web@1.4.0",
    exception: {
      values: [
        {
          type: "TypeError",
          value: "Cannot read properties of undefined (reading 'missing')",
          stacktrace: { frames },
        },
      ],
    },
    debug_meta: {
      images: [
        { type: "sourcemap", code_file: APP_JS, debug_id: APP_DEBUG_ID },
      ],
    },
  };
}

const appFiles = () =>
  new MemoryFiles().add(7, APP_DEBUG_ID, bundleFixture("app").map);

describe("source maps in ingest", () => {
  it("answers at once and writes the event once mapped", async () => {
    const files = appFiles();
    let open = () => {};
    files.gate = new Promise((r) => (open = r));
    const { deps, send, stored, outcomes } = setup(files);
    const answer = send(appEvent("207b2d8d67144641861f15687ec52538"));
    expect(answer).toMatchObject({
      status: 200,
      body: '{"id":"207b2d8d67144641861f15687ec52538"}',
    });
    // Nothing is written before the map is read.
    deps.writer.tick();
    expect(deps.writer.waiting).toBe(0);
    expect(deps.mapper!.size).toBe(1);
    open();
    const [event] = await stored();
    expect(event.eventId).toBe("207b2d8d67144641861f15687ec52538");
    expect(event.exceptions[0].frames.at(-1)).toMatchObject({
      file: "../src/app.ts",
      function: "loadCart",
      line: 2,
      column: 88,
      minified: { path: APP_JS, line: 3, column: 44, function: "n" },
    });
    expect(event.culprit).toBe("loadCart (../src/app.ts)");
    expect(deps.stats).toMatchObject({ accepted: 1, mapped: 1, unmapped: 0 });
    expect(outcomes()).toEqual(["error accepted  1"]);
  });

  it("answers with the id it will store, when the event has none", async () => {
    const { send, stored } = setup(appFiles());
    const answer = send(appEvent());
    const id = (JSON.parse(answer.body) as { id: string }).id;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect((await stored())[0].eventId).toBe(id);
  });

  it("writes the event as it came when its map is not there", async () => {
    const files = new MemoryFiles();
    const { deps, send, stored } = setup(files);
    send(appEvent());
    send(appEvent());
    const events = await stored();
    expect(events).toHaveLength(2);
    for (const e of events) {
      expect(e.exceptions[0].frames.at(-1)).toMatchObject({
        file: APP_JS,
        function: "n",
        line: 3,
        column: 44,
      });
      expect(e.exceptions[0].frames.at(-1)!.minified).toBeUndefined();
    }
    // The miss is remembered: the second event did not ask again.
    expect(files.reads).toHaveLength(1);
    expect(deps.stats).toMatchObject({ accepted: 2, mapped: 0, unmapped: 2 });
  });

  it("writes the event as it came when ClickHouse fails", async () => {
    const files = appFiles();
    files.fail = true;
    const { deps, send, stored } = setup(files);
    send(appEvent());
    const [event] = await stored();
    expect(event.exceptions[0].frames.at(-1)!.function).toBe("n");
    expect(deps.stats).toMatchObject({ accepted: 1, unmapped: 1 });
  });

  it("writes the event as it came when mapping runs out of time", async () => {
    const files = appFiles();
    const { deps, send, stored } = setup(files, { timeout: 0 });
    send(appEvent());
    const [event] = await stored();
    expect(event.exceptions[0].frames.at(-1)!.function).toBe("n");
    expect(files.reads).toEqual([]);
    expect(deps.stats).toMatchObject({ accepted: 1, unmapped: 1 });
  });

  it("writes the event as it came past the queue's count or bytes", async () => {
    const files = appFiles();
    let open = () => {};
    files.gate = new Promise((r) => (open = r));
    const { deps, send, stored } = setup(files, {
      events: 1,
      concurrency: 1,
    });
    send(appEvent());
    send(appEvent());
    // The second went past the queue and is written now, as it came.
    deps.writer.tick();
    expect(deps.writer.waiting).toBe(1);
    expect(deps.stats).toMatchObject({ accepted: 1, mapQueueFull: 1 });
    open();
    const events = await stored();
    expect(events.map((e) => e.exceptions[0].frames.at(-1)!.function)).toEqual([
      "n",
      "loadCart",
    ]);
    expect(deps.stats).toMatchObject({ accepted: 2, mapped: 1 });

    const small = setup(appFiles(), { bytes: 100 });
    small.send(appEvent());
    expect(small.deps.stats.mapQueueFull).toBe(1);
    expect(small.deps.mapper!.bytes).toBe(0);
  });

  it("keeps one app's burst from filling the queue for the others", async () => {
    const files = appFiles();
    let open = () => {};
    files.gate = new Promise((r) => (open = r));
    // Shares of 2 in 10: past its share an app leaves 4 free.
    const { deps, send, stored } = setup(files, { perApp: 2, events: 10 });
    for (let i = 0; i < 8; i++) send(appEvent());
    expect(deps.mapper!.size).toBe(6);
    expect(deps.stats.mapQueueFull).toBe(2);
    // Two other apps each still get their share.
    send(appEvent(), 8);
    send(appEvent(), 8);
    send(appEvent(), 9);
    send(appEvent(), 9);
    expect(deps.mapper!.size).toBe(10);
    expect(deps.stats.mapQueueFull).toBe(2);
    open();
    await stored();
    // Apps 8 and 9 have no maps of their own; app 7's six were mapped.
    expect(deps.stats).toMatchObject({ mapped: 6, unmapped: 4 });
    // Its room is free again.
    send(appEvent());
    expect(deps.mapper!.size).toBe(1);
  });

  it("holds a burst of one app while its map is first read, at the defaults", async () => {
    const files = appFiles();
    let open = () => {};
    files.gate = new Promise((r) => (open = r));
    const { deps, send, stored } = setup(files);
    for (let i = 0; i < 300; i++) send(appEvent());
    expect(deps.stats.mapQueueFull).toBe(0);
    // Another app still finds its share.
    for (let i = 0; i < 100; i++) send(appEvent(), 8);
    expect(deps.stats.mapQueueFull).toBe(0);
    send(appEvent());
    expect(deps.stats.mapQueueFull).toBe(1);
    open();
    await stored();
    expect(deps.stats).toMatchObject({ mapped: 300, unmapped: 100 });
  });

  it("maps events whose maps are in without waiting for a reading slot", async () => {
    const files = new MemoryFiles()
      .add(7, APP_DEBUG_ID, bundleFixture("app").map)
      .add(7, V1_ID, bundleFixture("orders-v1").map);
    const { deps, send, stored } = setup(files, { concurrency: 1 });
    send(appEvent());
    expect(await stored()).toHaveLength(1);
    // The only reading slot now waits on a map nobody has read yet.
    let open = () => {};
    files.gate = new Promise((r) => (open = r));
    send({
      platform: "javascript",
      exception: {
        values: [
          {
            type: "TypeError",
            value: "Cannot read properties of undefined (reading 'amount')",
            stacktrace: {
              frames: thrownFrames(
                bundleFixture("orders-v1").code,
                ORDERS_JS,
                (c) =>
                  (c.onOrder as (o: unknown) => void)({ lines: [{ qty: 1 }] }),
              ),
            },
          },
        ],
      },
      debug_meta: {
        images: [{ type: "sourcemap", code_file: ORDERS_JS, debug_id: V1_ID }],
      },
    });
    send(appEvent());
    send(appEvent());
    await until(() => deps.mapper!.size === 1);
    deps.writer.tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(deps.stats).toMatchObject({ mapped: 3 });
    open();
    expect(await stored()).toHaveLength(4);
    expect(deps.stats).toMatchObject({ mapped: 4, mapQueueFull: 0 });
  });

  it("drains on a stop, writing what still waits as it came", async () => {
    const files = appFiles();
    files.gate = new Promise(() => {});
    const { deps, send } = setup(files, { concurrency: 1 });
    send(appEvent());
    send(appEvent());
    await deps.mapper!.drain(Date.now() + 20);
    // One is still being mapped; the one waiting was written.
    expect(deps.mapper!.size).toBe(1);
    expect(deps.stats).toMatchObject({ accepted: 1, unmapped: 1 });
  });

  it("leaves events without maps to the usual path", async () => {
    const files = appFiles();
    const { deps, send, stored } = setup(files);
    const plain = appEvent();
    delete plain.debug_meta;
    send(plain);
    expect(deps.mapper!.size).toBe(0);
    expect(await stored()).toHaveLength(1);
    expect(files.reads).toEqual([]);
    expect(deps.stats).toMatchObject({ accepted: 1, mapped: 0, unmapped: 0 });
  });

  it("groups the same error from two builds as one, by its source names", async () => {
    // One app, two releases: the same file, every minified name changed.
    const files = new MemoryFiles()
      .add(7, V1_ID, bundleFixture("orders-v1").map)
      .add(7, V2_ID, bundleFixture("orders-v2").map);
    const build = (name: string, id: string) => ({
      platform: "javascript",
      exception: {
        values: [
          {
            type: "TypeError",
            value: "Cannot read properties of undefined (reading 'amount')",
            stacktrace: {
              frames: thrownFrames(bundleFixture(name).code, ORDERS_JS, (c) =>
                (c.onOrder as (o: unknown) => void)({ lines: [{ qty: 1 }] }),
              ),
            },
          },
        ],
      },
      debug_meta: {
        images: [{ type: "sourcemap", code_file: ORDERS_JS, debug_id: id }],
      },
    });

    const unmapped = setup(null);
    unmapped.send(build("orders-v1", V1_ID));
    unmapped.send(build("orders-v2", V2_ID));
    const [a, b] = await unmapped.stored();
    expect(a.grouping.hash).not.toBe(b.grouping.hash);

    const mapped = setup(files);
    mapped.send(build("orders-v1", V1_ID));
    mapped.send(build("orders-v2", V2_ID));
    const [c, d] = await mapped.stored();
    expect(c.grouping.parts).toEqual([
      "TypeError",
      "../src/main.ts",
      "../src/orders.ts orderTotal",
      "../src/orders.ts lineTotal",
    ]);
    expect(d.grouping).toEqual(c.grouping);
    // V8's names stay on the frames, and under minified.
    expect(c.exceptions[0].frames[0].function).toBe("Object.i [as onOrder]");
    expect(d.exceptions[0].frames[0].minified!.function).toBe(
      "Object.a [as onOrder]",
    );
  });
});
