import { afterEach, describe, expect, it } from "vitest";
import {
  forgetPlace,
  isRegion,
  knowPlaces,
  overridePlace,
  placeOf,
  placesSnapshot,
  regionName,
  regionOf,
  registerPlace,
  registerRegion,
  setHomeRegion,
} from "./regions";

afterEach(() => forgetPlace());

describe("the registry handed to the browser", () => {
  it("knows the same regions, places and home as the server's", () => {
    const office = registerRegion("South Office")!;
    registerPlace({ code: "desk", label: "Desk", region: office });
    overridePlace("iad", { label: "Virginia" });
    setHomeRegion("asia");
    const sent = JSON.parse(JSON.stringify(placesSnapshot()));

    forgetPlace();
    expect(isRegion("south-office")).toBe(false);
    expect(regionOf("desk")).toBe("europe");

    knowPlaces(sent);
    expect(isRegion("south-office")).toBe(true);
    expect(regionName("south-office")).toBe("South Office");
    expect(regionOf("desk")).toBe("south-office");
    expect(placeOf("iad")).toEqual({
      code: "iad",
      label: "Virginia",
      region: "north-america",
    });
    expect(regionOf("unheard-of")).toBe("asia");
  });
});
