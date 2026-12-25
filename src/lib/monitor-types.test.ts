import { describe, expect, it } from "vitest";
import { checkLate } from "./monitor-types";
describe("checkLate", () => {
  it("is late after three intervals, five minutes at the least", () => {
    const now = 1_000_000_000;
    expect(checkLate("http", now - 2 * 60_000, 60, now)).toBe(false);
    expect(checkLate("http", now - 4 * 60_000, 60, now)).toBe(false);
    expect(checkLate("http", now - 6 * 60_000, 60, now)).toBe(true);
    // Five-minute plans get fifteen.
    expect(checkLate("http", now - 14 * 60_000, 300, now)).toBe(false);
    expect(checkLate("http", now - 16 * 60_000, 300, now)).toBe(true);
    // A certificate is hourly whatever the server's interval is.
    expect(checkLate("certificate", now - 2 * 3_600_000, 60, now)).toBe(false);
    expect(checkLate("certificate", now - 4 * 3_600_000, 60, now)).toBe(true);
    // Heartbeats and components keep their own clocks.
    expect(checkLate("heartbeat", now - 24 * 3_600_000, 60, now)).toBe(false);
    expect(checkLate("component", null, 60, now)).toBe(false);
    expect(checkLate("http", null, 60, now)).toBe(false);
  });
});
