import { beforeEach, describe, expect, it } from "vitest";
import {
  HEALTH_MIN_MONITORS,
  HEALTH_WINDOW_MS,
  newPlaceHealth,
  noteReading,
  reviewPlaces,
  SET_ASIDE_MS,
} from "./place-health";
import { useTestPlaces } from "./test-places";

beforeEach(() => useTestPlaces());

/** `n` monitors read at each place, `failed` of them failing there. */
function readings(places: Record<string, { n: number; failed: number }>) {
  const health = newPlaceHealth();
  for (const [place, { n, failed }] of Object.entries(places))
    for (let i = 0; i < n; i++)
      noteReading(health, place, `m${i}`, i >= failed, 1000);
  return health;
}

const MANY = HEALTH_MIN_MONITORS;

describe("place health", () => {
  it("sets aside a place failing nearly everything while another is fine, once", () => {
    const health = readings({
      iad: { n: MANY, failed: MANY },
      madrid: { n: MANY, failed: 0 },
    });
    expect(reviewPlaces(health, 2000)).toEqual({
      aside: new Set(["iad"]),
      newly: ["iad"],
    });
    expect(reviewPlaces(health, 3000).newly).toEqual([]);
    expect(reviewPlaces(health, 2000 + SET_ASIDE_MS).aside).toEqual(new Set());
  });

  it("leaves everyone in when every place fails, and when few monitors say so", () => {
    expect(
      reviewPlaces(
        readings({
          iad: { n: MANY, failed: MANY },
          madrid: { n: MANY, failed: MANY },
        }),
        2000,
      ).aside,
    ).toEqual(new Set());
    expect(
      reviewPlaces(
        readings({
          iad: { n: MANY - 1, failed: MANY - 1 },
          madrid: { n: MANY, failed: 0 },
        }),
        2000,
      ).aside,
    ).toEqual(new Set());
  });

  it("never sets aside this box, and forgets old readings", () => {
    const health = readings({
      madrid: { n: MANY, failed: MANY },
      iad: { n: MANY, failed: 0 },
    });
    expect(reviewPlaces(health, 2000, "madrid").aside).toEqual(new Set());
    reviewPlaces(health, 1000 + HEALTH_WINDOW_MS + 1);
    expect(health.readings.size).toBe(0);
  });
});
