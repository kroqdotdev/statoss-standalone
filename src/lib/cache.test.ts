import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheSize, cached, cachedFor, clearCache } from "./cache";
import {
  bumpCheckVersion,
  bumpDataVersion,
  getDataVersion,
} from "./data-version";

const MINUTE = 60_000;

describe("cached", () => {
  beforeEach(() => clearCache());

  it("computes once per key while the version is unchanged", () => {
    const compute = vi.fn(() => ({ n: 1 }));
    const first = cached("k", compute, 7);
    const second = cached("k", compute, 7);
    expect(second).toBe(first);
    expect(compute).toHaveBeenCalledOnce();
  });

  it("recomputes when the version moves and replaces the entry", () => {
    const compute = vi.fn(() => Math.random());
    cached("k", compute, 1);
    cached("k", compute, 2);
    cached("k", compute, 2);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("keeps keys apart", () => {
    expect(cached("a", () => "a", 1)).toBe("a");
    expect(cached("b", () => "b", 1)).toBe("b");
  });

  it("follows the global data version by default", () => {
    const compute = vi.fn(() => getDataVersion());
    const before = cached("v", compute);
    bumpDataVersion();
    const after = cached("v", compute);
    expect(after).toBe(before + 1);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("goes stale with new checks as with edits", () => {
    const compute = vi.fn(() => 1);
    cached("k", compute);
    bumpCheckVersion();
    cached("k", compute);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("lets go of entries from older versions once the version moves", () => {
    cached("gone", () => 1);
    cached("kept", () => 1);
    expect(cacheSize()).toBe(2);
    bumpCheckVersion();
    cached("kept", () => 2);
    expect(cacheSize()).toBe(1);
  });
});

describe("cachedFor", () => {
  const T0 = Date.UTC(2026, 8, 24, 10, 30, 0);
  const at = (ms: number) => vi.setSystemTime(ms);

  beforeEach(() => {
    clearCache();
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => vi.useRealTimers());

  it("serves the same value across ticks until its time is up", () => {
    const compute = vi.fn(() => ({ n: 1 }));
    const first = cachedFor("k", 15 * MINUTE, compute);
    bumpCheckVersion();
    at(T0 + 14 * MINUTE);
    bumpCheckVersion();
    expect(cachedFor("k", 15 * MINUTE, compute)).toBe(first);
    expect(compute).toHaveBeenCalledOnce();
    at(T0 + 15 * MINUTE);
    expect(cachedFor("k", 15 * MINUTE, compute)).not.toBe(first);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("never serves past the end it was given", () => {
    const compute = vi.fn(() => 1);
    cachedFor("k", 15 * MINUTE, compute, T0 + MINUTE);
    at(T0 + MINUTE - 1);
    cachedFor("k", 15 * MINUTE, compute, T0 + MINUTE);
    expect(compute).toHaveBeenCalledOnce();
    at(T0 + MINUTE);
    cachedFor("k", 15 * MINUTE, compute, T0 + 2 * MINUTE);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("is cleared by an edit", () => {
    const compute = vi.fn(() => 1);
    cachedFor("k", 15 * MINUTE, compute);
    bumpDataVersion();
    cachedFor("k", 15 * MINUTE, compute);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("keeps apart from a per-tick entry under the same key", () => {
    expect(cachedFor("k", MINUTE, () => "timed")).toBe("timed");
    expect(cached("k", () => "tick")).toBe("tick");
    expect(cachedFor("k", MINUTE, () => "timed again")).toBe("timed again");
  });

  it("lets go of entries past their time once the version moves", () => {
    cachedFor("short", MINUTE, () => 1);
    cachedFor("long", 15 * MINUTE, () => 1);
    cached("tick", () => 1);
    expect(cacheSize()).toBe(3);
    at(T0 + 2 * MINUTE);
    bumpCheckVersion();
    cached("tick", () => 2);
    // The expired entry and the last tick's are gone; the long one waits.
    expect(cacheSize()).toBe(2);
    bumpDataVersion();
    cached("tick", () => 3);
    expect(cacheSize()).toBe(1);
  });
});
