import { describe, expect, it, vi } from "vitest";
import { TtlCache } from "./ttl-cache";

describe("TtlCache", () => {
  it("serves a kept answer until it is old, then loads again", async () => {
    const cache = new TtlCache(10);
    const load = vi.fn(async () => Math.random());
    const first = await cache.get("a", 1000, load, 0);
    expect(await cache.get("a", 1000, load, 999)).toBe(first);
    expect(load).toHaveBeenCalledTimes(1);
    const later = await cache.get("a", 1000, load, 1000);
    expect(later).not.toBe(first);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps each key apart", async () => {
    const cache = new TtlCache(10);
    expect(await cache.get("a", 1000, async () => 1, 0)).toBe(1);
    expect(await cache.get("b", 1000, async () => 2, 0)).toBe(2);
    expect(await cache.get("a", 1000, async () => 3, 0)).toBe(1);
  });

  it("shares one load between callers that ask while it runs", async () => {
    const cache = new TtlCache(10);
    let release: (n: number) => void = () => {};
    const load = vi.fn(
      () => new Promise<number>((resolve) => (release = resolve)),
    );
    const both = Promise.all([
      cache.get("a", 1000, load, 0),
      cache.get("a", 1000, load, 1),
    ]);
    release(7);
    expect(await both).toEqual([7, 7]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not keep a load that failed", async () => {
    const cache = new TtlCache(10);
    await expect(
      cache.get(
        "a",
        1000,
        async () => {
          throw new Error("no");
        },
        0,
      ),
    ).rejects.toThrow("no");
    // The failure is dropped on a later tick; the next ask loads again.
    await new Promise((go) => setImmediate(go));
    expect(cache.size).toBe(0);
    expect(await cache.get("a", 1000, async () => 5, 1)).toBe(5);
  });

  it("holds at most max answers, dropping the oldest, and the expired first", async () => {
    const cache = new TtlCache(3);
    for (const [i, k] of ["a", "b", "c"].entries())
      await cache.get(k, 1000, async () => i, 0);
    expect(cache.size).toBe(3);
    await cache.get("d", 1000, async () => 3, 1);
    expect(cache.size).toBe(3);
    // "a" went: asked for again it loads.
    const load = vi.fn(async () => 9);
    expect(await cache.get("a", 1000, load, 2)).toBe(9);
    expect(load).toHaveBeenCalledTimes(1);
    // Everything older than its time goes before anything is dropped for room.
    await cache.get("e", 10_000, async () => 4, 5000);
    expect(cache.size).toBe(1);
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it("never grows past max however many keys are asked for", async () => {
    const cache = new TtlCache(50);
    for (let i = 0; i < 500; i++)
      await cache.get(`k${i}`, 60_000, async () => i, i);
    expect(cache.size).toBe(50);
  });
});
