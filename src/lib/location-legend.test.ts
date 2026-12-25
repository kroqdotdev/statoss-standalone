import { describe, expect, it } from "vitest";
import type { MonitorView } from "@/components/status/MonitorSection";
import { unlinedLocations } from "./location-legend";
import type { LocationLine } from "./queries";
import { locationViews } from "./status-data";

const line = (location: string, up: number[]): LocationLine => ({
  location,
  up,
  latencySum: up.map((n) => n * 100),
});

describe("location views", () => {
  it("draws lines only for the counted locations and lists every location with readings", () => {
    const all = [
      line("a", [1, 1]),
      line("b", [1, 0]),
      line("far", [0, 1]),
      line("idle", [0, 0]),
    ];
    const view = locationViews(all, ["a", "b"]);
    expect(view.lines?.map((l) => l.label)).toEqual(["a", "b"]);
    expect(view.checkedFrom).toEqual([
      { label: "a", counted: true },
      { label: "b", counted: true },
      { label: "far", counted: false },
    ]);
    // A single counted location is the bars themselves: no lines.
    expect(locationViews(all, ["a"]).lines).toEqual([]);
    expect(locationViews(all, null).lines).toHaveLength(3);
  });

  it("names up-and-down-only locations, and the counted one when no line is drawn", () => {
    const monitor = (views: ReturnType<typeof locationViews>) =>
      ({ ...views }) as MonitorView;
    const all = [line("a", [1]), line("b", [1]), line("far", [1])];
    expect(unlinedLocations([monitor(locationViews(all, ["a", "b"]))])).toEqual(
      {
        timed: [],
        upOnly: ["far"],
      },
    );
    expect(unlinedLocations([monitor(locationViews(all, ["a"]))])).toEqual({
      timed: ["a"],
      upOnly: ["b", "far"],
    });
    // Counted on one monitor, it is not up-and-down only on the page.
    expect(
      unlinedLocations([
        monitor(locationViews(all, ["a", "b"])),
        monitor(locationViews(all, ["a", "far"])),
      ]),
    ).toEqual({ timed: [], upOnly: [] });
    expect(unlinedLocations([monitor(locationViews(all, null))])).toEqual({
      timed: [],
      upOnly: [],
    });
  });
});
