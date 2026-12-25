import { describe, expect, it } from "vitest";
import { hostStats, primeHostStats } from "../../prober/host.mjs";

describe("hostStats", () => {
  it("describes the machine it runs on", async () => {
    primeHostStats();
    const stats = await hostStats(process.cwd());
    expect(stats.hostname.length).toBeGreaterThan(0);
    expect(stats.cpus).toBeGreaterThan(0);
    expect(stats.load).toHaveLength(3);
    expect(stats.memTotal).toBeGreaterThan(0);
    expect(stats.memAvailable).toBeLessThanOrEqual(stats.memTotal);
    expect(stats.disk?.total).toBeGreaterThan(0);
    expect(stats.disk?.free).toBeLessThanOrEqual(stats.disk?.total ?? 0);
    expect(stats.process.rss).toBeGreaterThan(0);
    expect(stats.nodeVersion).toMatch(/^v\d+/);
    // The first sample within a second of priming has no rate yet; either is fine.
    expect(stats.cpuBusy === null || stats.cpuBusy >= 0).toBe(true);
  });
});
