import {
  forgetPlace,
  registerPlace,
  registerRegion,
  setHomeRegion,
  type Place,
} from "./regions";

/**
 * Probers for tests, as if each had polled and said where it is. Fly.io's
 * region codes (iad, sin, lhr and the rest) need no registering.
 */
export const TEST_PLACES: readonly Place[] = [
  { code: "oslo", label: "Oslo, Norway", region: "europe" },
  { code: "berlin", label: "Berlin, Germany", region: "europe" },
  { code: "lisbon", label: "Lisbon, Portugal", region: "europe" },
  { code: "madrid", label: "Madrid, Spain", region: "europe" },
];

/**
 * Starts the registry over with the test places, Europe at home. A place's
 * region may be given by its name, "Office", as a prober says it.
 */
export function useTestPlaces(extra: readonly Place[] = []): void {
  forgetPlace();
  setHomeRegion("europe");
  for (const place of [...TEST_PLACES, ...extra])
    registerPlace({
      ...place,
      region: registerRegion(place.region) ?? place.region,
    });
}
