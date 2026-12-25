import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ChartMarkers,
  LABEL_GAP_PX,
  LANE_PX,
  MARKER_GAP_PX,
  groupMarkers,
  labelPlaces,
  laneLabel,
} from "./ChartMarkers";

const FROM = Date.UTC(2026, 9, 8, 0);
const HOUR = 60 * 60 * 1000;

const drawn = (
  markers: Parameters<typeof ChartMarkers>[0]["markers"],
  noun?: Parameters<typeof ChartMarkers>[0]["noun"],
) =>
  renderToStaticMarkup(
    createElement(ChartMarkers, {
      markers,
      from: FROM,
      to: FROM + 4 * HOUR,
      noun,
    }),
  );

describe("ChartMarkers", () => {
  it("draws a deploy as a button named by its versions, where it shipped", () => {
    const html = drawn([{ at: FROM + HOUR, label: "web@1.4.0, api@2.3.1" }]);
    expect(html).toContain('aria-label="Deploy web@1.4.0, api@2.3.1"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("left:25%");
    // The name itself shows only once the button is focused, tapped or hovered.
    expect(html).not.toContain('role="tooltip"');
  });

  it("stands in a 16px lane above the plot, plum, with a dashed line down it", () => {
    const html = drawn([{ at: FROM + HOUR, label: "v1.8.2" }]);
    expect(LANE_PX).toBe(16);
    expect(html).toContain("top:-16px");
    expect(html).toContain("bg-brand");
    expect(html).toContain("border-dashed");
    // Its name is in the lane once the plot is measured, not before.
    expect(html).not.toContain(">v1.8.2<");
  });

  it("leaves out a deploy outside the span, and draws nothing with none", () => {
    const html = drawn([
      { at: FROM - HOUR, label: "before" },
      { at: FROM + 2 * HOUR, label: "inside" },
      { at: FROM + 5 * HOUR, label: "after" },
    ]);
    expect(html).toContain("Deploy inside");
    expect(html).not.toContain("Deploy before");
    expect(html).not.toContain("Deploy after");
    expect(drawn([])).toBe("");
  });

  it("calls an app's release a release where those are what is marked", () => {
    const html = drawn([{ at: FROM + HOUR, label: "web@1.4.0" }], "Release");
    expect(html).toContain('aria-label="Release web@1.4.0"');
    expect(html).not.toContain("Deploy");
  });
});

describe("groupMarkers", () => {
  // A plot 480px wide over 4 hours: 24px is 12 minutes.
  const WIDTH = 480;
  const MIN = 60 * 1000;
  const TO = FROM + 4 * HOUR;
  const at = (minutes: number, label: string) => ({
    at: FROM + minutes * MIN,
    label,
  });
  const told = (markers: ReturnType<typeof at>[], width: number | null) =>
    groupMarkers(markers, FROM, TO, width).map((g) => [
      (g.at - FROM) / MIN,
      g.labels,
    ]);

  it("merges markers closer than 24px into one, at the earliest, naming all", () => {
    expect(MARKER_GAP_PX).toBe(24);
    expect(
      told(
        [
          at(71, "v1.8.2"),
          at(60, "api@2.3.1"),
          at(65, "worker@1.4.0"),
          // 12 minutes after the first is 24px: far enough to stand alone.
          at(72, "web@3.0.0"),
          at(200, "web@3.0.1"),
        ],
        WIDTH,
      ),
    ).toEqual([
      [60, ["api@2.3.1", "worker@1.4.0", "v1.8.2"]],
      [72, ["web@3.0.0"]],
      [200, ["web@3.0.1"]],
    ]);
  });

  it("measures from the button, not from the marker before", () => {
    // Each 10 minutes after the last: the third is 20 from the first.
    expect(told([at(0, "a"), at(10, "b"), at(20, "c")], WIDTH)).toEqual([
      [0, ["a", "b"]],
      [20, ["c"]],
    ]);
  });

  it("merges more on a narrower plot, and nothing with the width not known", () => {
    const markers = [at(60, "a"), at(80, "b"), at(120, "c")];
    expect(told(markers, WIDTH)).toHaveLength(3);
    // 120px over 4 hours: 24px is 48 minutes.
    expect(told(markers, 120)).toEqual([
      [60, ["a", "b"]],
      [120, ["c"]],
    ]);
    expect(told(markers, null)).toHaveLength(3);
    expect(told(markers, 0)).toHaveLength(3);
  });

  it("leaves out a marker outside the span", () => {
    expect(told([at(-1, "before"), at(241, "after")], WIDTH)).toEqual([]);
    expect(told([at(0, "start"), at(240, "end")], WIDTH)).toEqual([
      [0, ["start"]],
      [240, ["end"]],
    ]);
  });
});

describe("labelPlaces", () => {
  // A plot 480px wide over 4 hours: 2px a minute.
  const WIDTH = 480;
  const MIN = 60 * 1000;
  const TO = FROM + 4 * HOUR;
  const group = (minutes: number, ...labels: string[]) => ({
    at: FROM + minutes * MIN,
    labels,
  });
  const placed = (
    groups: ReturnType<typeof group>[],
    width: number | null = WIDTH,
  ) => labelPlaces(groups, FROM, TO, width);

  it("names a button with its first marker and how many more it stands for", () => {
    expect(laneLabel(["v1.8.2"])).toBe("v1.8.2");
    expect(laneLabel(["api@2.3.1", "worker@1.4.0", "v1.8.2"])).toBe(
      "api@2.3.1 +2",
    );
  });

  it("leaves a name out when the next marker is within 56px", () => {
    expect(LABEL_GAP_PX).toBe(56);
    // 27 minutes is 54px, 28 minutes is 56px.
    const near = placed([group(10, "a"), group(37, "b"), group(100, "c")]);
    expect(near[0]).toBeNull();
    expect(near[1]?.side).toBe("right");
    const far = placed([group(10, "a"), group(38, "b"), group(100, "c")]);
    expect(far[0]?.side).toBe("right");
  });

  it("cuts a name before the next marker's button", () => {
    // 100px to the next: 9px to the name and 8px clear of the button.
    const [first] = placed([group(10, "v1.8.2"), group(60, "v1.8.3")]);
    expect(first).toEqual({ side: "right", max: 83 });
  });

  it("turns the last name to the left where it would run off the end", () => {
    // 20px from the end: no room on the right, the whole plot on the left.
    const alone = placed([group(230, "v1.8.2")]);
    expect(alone[0]?.side).toBe("left");
    // With room on the right it stays there, up to the plot's end.
    expect(placed([group(120, "v1.8.2")])[0]).toEqual({
      side: "right",
      max: 231,
    });
  });

  it("cuts the name before a turned one, which keeps at least its 56px", () => {
    const [before, last] = placed([
      group(150, "api@2.3.1"),
      group(230, "v1.8.2"),
    ]);
    expect(last?.side).toBe("left");
    expect(before?.side).toBe("right");
    // The two names do not meet: the first ends before the last begins.
    const lastStarts = 460 - 9 - (last?.max ?? 0);
    expect(300 + 9 + (before?.max ?? 0)).toBeLessThan(lastStarts);
    expect(before?.max).toBeGreaterThan(LABEL_GAP_PX - 9 - 8 - 1);
  });

  it("leaves the last name out with room on neither side", () => {
    // 20px from the end, and the one before it 60px back with its own name.
    const [before, last] = placed([
      group(200, "api@2.3.1"),
      group(230, "worker@1.4.0"),
    ]);
    expect(before?.side).toBe("right");
    expect(last).toBeNull();
  });

  it("leaves every name out with the width not known", () => {
    expect(placed([group(10, "a"), group(100, "b")], null)).toEqual([
      null,
      null,
    ]);
    expect(placed([], WIDTH)).toEqual([]);
  });
});
