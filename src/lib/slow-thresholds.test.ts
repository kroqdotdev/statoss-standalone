import { beforeEach, describe, expect, it } from "vitest";
import { parseMonitorForm, fromJson } from "./monitor-form";
import {
  judgesSpeed,
  readRegionThresholds,
  regionFieldName,
  sharedThreshold,
  storedThresholds,
  thresholdAt,
} from "./slow-thresholds";
import { useTestPlaces } from "./test-places";

beforeEach(() => useTestPlaces());

const source = (fields: Record<string, string>) => (name: string) =>
  name in fields ? fields[name] : null;

/** A parse that has to succeed, unwrapped. */
function valuesOf(result: ReturnType<typeof parseMonitorForm>) {
  if (result.error !== undefined) throw new Error(result.error);
  return result.values;
}

describe("region thresholds", () => {
  it("judge a reading by its region's number, else the monitor's", () => {
    const own = { "north-america": 900 };
    expect(thresholdAt(500, own, "iad", "europe")).toBe(900);
    expect(thresholdAt(500, own, "madrid", "europe")).toBe(500);
    // No location: the box's own region.
    expect(thresholdAt(500, { europe: 300 }, null, "europe")).toBe(300);
    expect(thresholdAt(null, own, "iad", "europe")).toBe(900);
    expect(thresholdAt(null, own, "madrid", "europe")).toBeNull();
  });

  it("draw one line only where the counted regions agree", () => {
    const own = { "north-america": 900 };
    expect(sharedThreshold(500, own, ["europe"])).toBe(500);
    expect(sharedThreshold(500, own, ["north-america"])).toBe(900);
    expect(sharedThreshold(500, own, ["europe", "north-america"])).toBeNull();
    expect(sharedThreshold(500, null, ["europe", "north-america"])).toBe(500);
    expect(judgesSpeed(null, own)).toBe(true);
    expect(judgesSpeed(null, null)).toBe(false);
  });

  it("read the API's object and the form's fields, and leave them alone when neither is sent", () => {
    expect(
      readRegionThresholds(source({ slowThresholds: '{"north-america":800}' })),
    ).toEqual({ value: { "north-america": 800 } });
    expect(readRegionThresholds(source({ slowThresholds: "" }))).toEqual({
      value: null,
    });
    expect(
      readRegionThresholds(
        source({
          [regionFieldName("europe")]: "",
          [regionFieldName("asia")]: " 1200 ",
        }),
      ),
    ).toEqual({ value: { asia: 1200 } });
    // Every field sent empty: "The same in every region".
    expect(
      readRegionThresholds(source({ [regionFieldName("europe")]: "" })),
    ).toEqual({ value: null });
    expect(readRegionThresholds(source({}))).toEqual({ value: undefined });
  });

  it("name what is wrong", () => {
    expect(
      readRegionThresholds(source({ slowThresholds: '{"mars": 800}' })).error,
    ).toMatch(/"mars" is not one/);
    expect(
      readRegionThresholds(source({ slowThresholds: '{"asia": 20000}' })).error,
    ).toBe("Asia: slow above has to be a whole number from 1 to 9,999 ms.");
    expect(
      readRegionThresholds(source({ slowThresholds: "[800]" })).error,
    ).toMatch(/has to be an object/);
    expect(
      readRegionThresholds(source({ [regionFieldName("europe")]: "fast" }))
        .error,
    ).toMatch(/^Europe: /);
  });

  it("drop what a stored value should not hold", () => {
    // A region of one's own ("office") is kept, though the browser cannot
    // know it; a key no region could have is not.
    expect(
      storedThresholds({
        europe: 300,
        office: 5,
        "Not A Key": 9,
        asia: "x",
        oceania: 0,
      }),
    ).toEqual({ europe: 300, office: 5 });
    expect(storedThresholds(null)).toBeNull();
    expect(storedThresholds({})).toBeNull();
  });

  it("are saved with an HTTP monitor and cleared with a type that has no response time", () => {
    const http = parseMonitorForm(
      fromJson({
        name: "Shop",
        url: "https://example.com",
        slowThresholdMs: 400,
        slowThresholds: { "north-america": 800 },
      }),
    );
    expect(valuesOf(http)).toMatchObject({
      slowThresholdMs: 400,
      slowThresholds: { "north-america": 800 },
    });
    const heartbeat = parseMonitorForm(
      fromJson({
        name: "Backup",
        type: "heartbeat",
        periodMinutes: 60,
        slowThresholds: { "north-america": 800 },
      }),
    );
    expect(valuesOf(heartbeat).slowThresholds).toBeNull();
    const left = parseMonitorForm(
      fromJson({ name: "Shop", url: "https://example.com" }),
    );
    expect("slowThresholds" in valuesOf(left)).toBe(false);
  });
});
