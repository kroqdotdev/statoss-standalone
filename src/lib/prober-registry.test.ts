import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { prober } from "@/db/schema";
import { locationLabel } from "./locations";
import {
  loadProbers,
  namedPairs,
  noteProber,
  removeProber,
  renameProber,
  resetProberRows,
  SEEN_WRITE_MS,
  setProberRegion,
  storedProber,
} from "./prober-registry";
import { forgetPlace, regionName, regionOf } from "./regions";

let db: ReturnType<typeof openDb>["db"];
const T = Date.UTC(2026, 11, 25, 12);

beforeEach(() => {
  db = openDb(":memory:").db;
  forgetPlace();
  resetProberRows();
});
afterEach(() => vi.unstubAllEnvs());

/** As after a restart of the server: memory gone, the table kept. */
function restart() {
  forgetPlace();
  resetProberRows();
  loadProbers(db);
}

describe("a prober that says who it is", () => {
  it("is stored on its first poll, in the region it names", () => {
    noteProber(db, "office", { region: "Office", label: "Head office" }, T);
    expect(storedProber(db, "office")).toMatchObject({
      name: "office",
      region: "Office",
      label: "Head office",
      source: "self",
      firstSeenAt: T,
      lastSeenAt: T,
    });
    expect(regionOf("office")).toBe("office");
    expect(regionName("office")).toBe("Office");
    expect(locationLabel("office")).toBe("Head office");
  });

  it("on Fly.io needs nothing: its region code gives region and place", () => {
    noteProber(db, "ams", { fly: "ams" }, T);
    expect(regionOf("ams")).toBe("europe");
    expect(locationLabel("ams")).toBe("Amsterdam, Netherlands");
    // Under a name of its own, the code still places it.
    noteProber(db, "probe-1", { fly: "syd" }, T);
    expect(regionOf("probe-1")).toBe("oceania");
    expect(locationLabel("probe-1")).toBe("Sydney, Australia");
  });

  it("from before these fields is put in the server's region", () => {
    vi.stubEnv("HOME_REGION", "North America");
    noteProber(db, "old-box", {}, T);
    expect(storedProber(db, "old-box")?.region).toBe("North America");
    expect(regionOf("old-box")).toBe("north-america");
    expect(locationLabel("old-box")).toBe("old-box");
  });

  it("is written again about once a minute, not on every poll", () => {
    noteProber(db, "office", { region: "Office" }, T);
    noteProber(db, "office", { region: "Office" }, T + 5_000);
    expect(storedProber(db, "office")?.lastSeenAt).toBe(T);
    noteProber(db, "office", { region: "Office" }, T + SEEN_WRITE_MS);
    expect(storedProber(db, "office")?.lastSeenAt).toBe(T + SEEN_WRITE_MS);
  });

  it("moves when it says something new while the server runs", () => {
    noteProber(db, "office", { region: "Office" }, T);
    noteProber(db, "office", { region: "Asia", label: "Tokyo" }, T + 1000);
    expect(storedProber(db, "office")).toMatchObject({
      region: "Asia",
      label: "Tokyo",
      lastSeenAt: T + 1000,
    });
    expect(regionOf("office")).toBe("asia");
  });
});

describe("what the dashboard and the configuration say", () => {
  it("keeps a rename and a move across a restart, over what the prober says", () => {
    noteProber(db, "office", { region: "Office", label: "Head office" }, T);
    renameProber(db, "office", "Basement rack");
    expect(setProberRegion(db, "office", "Europe")).toBe("europe");
    restart();
    expect(locationLabel("office")).toBe("Basement rack");
    expect(regionOf("office")).toBe("europe");
    noteProber(db, "office", { region: "Office", label: "Head office" }, T + 1);
    expect(locationLabel("office")).toBe("Basement rack");
    expect(regionOf("office")).toBe("europe");
    // A name cleared shows the prober's own again.
    renameProber(db, "office", "");
    expect(locationLabel("office")).toBe("office");
  });

  it("lets LOCATION_LABELS and LOCATION_REGIONS win over both", () => {
    vi.stubEnv("LOCATION_LABELS", "office=Lyon office, France");
    vi.stubEnv("LOCATION_REGIONS", "office=Nordics");
    noteProber(db, "office", { region: "Office", label: "Head office" }, T);
    restart();
    expect(locationLabel("office")).toBe("Lyon office, France");
    expect(regionOf("office")).toBe("nordics");
    expect(regionName("nordics")).toBe("Nordics");
  });

  it("forgets a removed prober until it polls again", () => {
    noteProber(db, "office", { region: "Office" }, T);
    removeProber(db, "office");
    expect(db.select().from(prober).all()).toEqual([]);
    expect(regionOf("office")).toBe("europe");
    noteProber(db, "office", { region: "Office" }, T + 1);
    expect(regionOf("office")).toBe("office");
  });

  it("refuses a region without a letter or digit, and a prober it does not know", () => {
    noteProber(db, "office", {}, T);
    expect(setProberRegion(db, "office", "---")).toBeNull();
    expect(setProberRegion(db, "nobody", "Europe")).toBeNull();
  });
});

describe("name=value pairs", () => {
  it("lets a value hold a comma", () => {
    expect([...namedPairs("a=Oslo, Norway,b = Asia, c=,=x").entries()]).toEqual(
      [
        ["a", "Oslo, Norway"],
        ["b", "Asia"],
      ],
    );
  });
});
