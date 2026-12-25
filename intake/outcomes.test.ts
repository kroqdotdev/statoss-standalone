import { describe, expect, it } from "vitest";
import { MAX_ROWS, MAX_ROWS_PER_APP, Outcomes } from "./outcomes.ts";

const T = Date.parse("2026-10-07T12:00:10Z");

describe("Outcomes", () => {
  it("caps each app's rows a minute, accepted aside", () => {
    const o = new Outcomes();
    for (let i = 0; i < MAX_ROWS_PER_APP + 50; i++)
      o.add(8, "error", "invalid", `r${i}`, 1, T);
    o.add(8, "error", "accepted", "", 3, T);
    o.add(7, "error", "invalid", "too_large", 1, T);
    expect(o.overflow).toBe(50);
    const rows = o.take(T, true);
    expect(
      rows.filter((r) => r.app === 8 && r.outcome === "invalid"),
    ).toHaveLength(MAX_ROWS_PER_APP);
    expect(rows).toContainEqual(
      expect.objectContaining({ app: 8, outcome: "accepted", quantity: 3 }),
    );
    expect(rows).toContainEqual(
      expect.objectContaining({ app: 7, reason: "too_large" }),
    );
    // A new minute starts each app's count again.
    o.add(8, "error", "invalid", "fresh", 1, T + 60_000);
    expect(o.take(T + 60_000, true)).toHaveLength(1);
  });

  it("never drops accepted counts, however full the rest is", () => {
    const o = new Outcomes();
    for (let app = 0; app < MAX_ROWS / MAX_ROWS_PER_APP + 10; app++)
      for (let i = 0; i < MAX_ROWS_PER_APP; i++)
        o.add(app, "error", "invalid", `r${i}`, 1, T);
    expect(o.overflow).toBeGreaterThan(0);
    for (let app = 1000; app < 1100; app++)
      o.add(app, "error", "accepted", "", 1, T);
    const accepted = o.take(T, true).filter((r) => r.outcome === "accepted");
    expect(accepted).toHaveLength(100);
  });
});
