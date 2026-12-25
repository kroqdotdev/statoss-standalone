import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkLocations,
  countsForLatency,
  homePlaceChoice,
  homePlaceRegions,
  homePlacesFor,
  homeRegionViews,
  latencyChoice,
  latencyLocationsFor,
  locationLabel,
  monitorHomeChoice,
} from "./locations";
import { useTestPlaces } from "./test-places";

beforeEach(() => useTestPlaces());

describe("location labels", () => {
  afterEach(() => {
    delete process.env.LOCATION_LABELS;
  });

  it("reads labels that carry a country after a comma", () => {
    process.env.LOCATION_LABELS =
      "madrid=Madrid, Spain,berlin=Berlin, Germany, lisbon = Lisbon, Portugal";
    expect(locationLabel("madrid")).toBe("Madrid, Spain");
    expect(locationLabel("berlin")).toBe("Berlin, Germany");
    expect(locationLabel("lisbon")).toBe("Lisbon, Portugal");
    expect(locationLabel("elsewhere")).toBe("elsewhere");
    // The catalogue names a place LOCATION_LABELS leaves out.
    expect(locationLabel("sin")).toBe("Singapore");
  });
});

describe("response time locations", () => {
  afterEach(() => {
    delete process.env.PROBER_NAME;
    delete process.env.PROBER_SPARES;
    delete process.env.HOME_REGION;
    delete process.env.LOCATION_LABELS;
  });

  it("lists this box's region first, then those of the probers it knows, spares left out", () => {
    useTestPlaces([
      { code: "iad", label: "Ashburn, USA", region: "north-america" },
      { code: "sin", label: "Singapore", region: "asia" },
      {
        code: "office",
        label: "Head office",
        region: "Office",
      },
    ]);
    process.env.PROBER_SPARES = "sin";
    expect(checkLocations()).toEqual([
      { name: "europe", label: "Europe" },
      { name: "north-america", label: "North America" },
      { name: "office", label: "Office" },
    ]);
    // This box's region comes first, wherever it is.
    process.env.HOME_REGION = "Office";
    expect(checkLocations().map((l) => l.name)).toEqual([
      "office",
      "europe",
      "north-america",
    ]);
  });

  it("stores regions, a place standing for its region, with this box's alone as the default", () => {
    useTestPlaces([
      { code: "iad", label: "Ashburn, USA", region: "north-america" },
      {
        code: "office",
        label: "Head office",
        region: "Office",
      },
    ]);
    const available = checkLocations();
    expect(latencyChoice(["europe"], available)).toEqual({ value: null });
    expect(latencyChoice(["europe"], available, false)).toEqual({
      value: ["europe"],
    });
    expect(latencyChoice(["north-america", "europe"], available)).toEqual({
      value: ["europe", "north-america"],
    });
    expect(latencyChoice(["iad", "iad"], available)).toEqual({
      value: ["north-america"],
    });
    // A region by the name it goes by, one of one's own too.
    expect(latencyChoice(["North America", "Office"], available)).toEqual({
      value: ["north-america", "office"],
    });
    expect(latencyChoice([], available)).toMatchObject({
      error: expect.stringContaining("at least one"),
    });
    expect(latencyChoice(["mars"], available)).toMatchObject({
      error: expect.stringContaining("mars"),
    });
  });

  it("counts a reading from this box's region by default, from a chosen region or place, or with no place", () => {
    expect(countsForLatency(null, "berlin")).toBe(true);
    expect(countsForLatency(null, "iad")).toBe(false);
    expect(countsForLatency(["north-america"], "iad")).toBe(true);
    expect(countsForLatency(["iad"], "iad")).toBe(true);
    expect(countsForLatency(["north-america"], "madrid")).toBe(false);
    expect(countsForLatency(["north-america"], null)).toBe(true);
    expect(latencyLocationsFor(null, ["europe"])).toEqual(["europe"]);
    expect(latencyLocationsFor(["asia"], ["europe"])).toEqual(["asia"]);
    expect(latencyLocationsFor(null, null)).toBeNull();
  });
});

describe("home places", () => {
  it("offers the regions with two places or more, this box among them", () => {
    expect(homePlaceRegions().map((r) => r.region)).toEqual(["europe"]);
    expect(homePlaceRegions()[0].places.map((p) => p.label)).toEqual([
      "Berlin, Germany",
      "Lisbon, Portugal",
      "Madrid, Spain",
      "Oslo, Norway",
      "This server",
    ]);
    useTestPlaces([
      { code: "iad", label: "Ashburn, USA", region: "north-america" },
      { code: "sjc", label: "San Jose, USA", region: "north-america" },
    ]);
    const more = homePlaceRegions();
    expect(more.map((r) => r.region)).toEqual(["europe", "north-america"]);
    expect(more[1].places.map((p) => p.name)).toEqual(["iad", "sjc"]);
  });

  it("takes one place per region for a page, or none for the fastest", () => {
    expect(homePlaceChoice(["berlin"])).toEqual({
      value: ["berlin"],
    });
    expect(homePlaceChoice([])).toEqual({ value: null });
    expect(homePlaceChoice(["berlin", "oslo"])).toEqual({
      error: "Name one place for Europe.",
    });
    expect(homePlaceChoice(["europe"])).toMatchObject({
      error: expect.stringContaining("europe is not a place"),
    });
    expect(homePlaceChoice(["iad"])).toEqual({
      error: "North America has one place to check from.",
    });
    expect(monitorHomeChoice("asia")).toEqual({
      error: "Asia has one place to check from.",
    });
  });

  it("takes places and regions for a monitor, and nothing for the page's", () => {
    expect(monitorHomeChoice("")).toEqual({ value: null });
    expect(monitorHomeChoice("[]")).toEqual({ value: null });
    expect(monitorHomeChoice('["oslo"]')).toEqual({ value: ["oslo"] });
    expect(monitorHomeChoice("europe")).toEqual({ value: ["europe"] });
    expect(monitorHomeChoice("europe,oslo")).toEqual({
      error: "Name one place for Europe.",
    });
    expect(monitorHomeChoice("{")).toMatchObject({
      error: expect.stringContaining("has to be a list"),
    });
  });

  it("resolves a monitor's places region by region over its page's", () => {
    expect(homePlacesFor(null, ["berlin"])).toEqual(["berlin"]);
    expect(homePlacesFor(["oslo"], ["berlin"])).toEqual(["oslo"]);
    // A region's name leaves it to its fastest place.
    expect(homePlacesFor(["europe"], ["berlin"])).toEqual([]);
    expect(homePlacesFor([], ["berlin"])).toEqual(["berlin"]);
    expect(homePlacesFor(["sjc"], ["berlin"])).toEqual(["berlin", "sjc"]);
    expect(homePlacesFor(null, null)).toEqual([]);
  });

  it("shows a page's saved place that is no longer offered", () => {
    const [europe] = homeRegionViews(homePlaceRegions(), ["cdg"]);
    expect(europe.named).toBe("cdg");
    expect(europe.places.map((p) => p.name)).toContain("cdg");
  });
});
