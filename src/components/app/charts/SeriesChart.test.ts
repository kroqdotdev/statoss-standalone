import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ActionMenu } from "../ActionMenu";
import { SeriesChart, niceTop } from "./SeriesChart";

const FROM = Date.UTC(2026, 9, 8, 0);
const HOUR = 60 * 60 * 1000;
const NOW = FROM + 5 * HOUR;

const chart = (over: Partial<Parameters<typeof SeriesChart>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(SeriesChart, {
      series: [
        {
          key: "error",
          label: "Error",
          color: "var(--fail)",
          points: [0, 3, 5, 0],
          total: 8,
        },
        {
          key: "warning",
          label: "Warning",
          color: "var(--timeout)",
          points: [1, 0, 2, 0],
          total: 3,
        },
      ],
      from: FROM,
      to: FROM + 4 * HOUR,
      bucketMs: HOUR,
      now: NOW,
      title: "Events",
      ...over,
    }),
  );

describe("the series chart from the keyboard and a touch", () => {
  it("is a slider with a value read out, and says how to use it", () => {
    const html = chart();
    expect(html).toContain('role="slider"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="3"');
    // Before a pick, the whole span with each series' total.
    expect(html).toMatch(/aria-valuetext="[^"]*Error 8, Warning 3"/);
    expect(html).toContain("Left and Right pick a time.");
  });

  it("names a deploy marker on a button that opens on focus and tap", () => {
    const html = chart({
      markers: [{ at: FROM + 2 * HOUR, label: "web@1.4.0" }],
    });
    expect(html).toContain('aria-label="Deploy web@1.4.0"');
    expect(html).toContain('aria-expanded="false"');
    // The name itself shows only once the button is focused or tapped.
    expect(html).not.toContain('role="tooltip"');
  });

  it("is a plain image in a row of figures, with no stop for the keyboard", () => {
    const html = chart({ compact: true, markers: [{ at: FROM, label: "x" }] });
    expect(html).toContain('role="img"');
    expect(html).not.toContain('role="slider"');
    expect(html).not.toContain("Deploy x");
  });

  it("reads each series' total at rest in the row above the plot, with no floating box", () => {
    const html = chart();
    const caption = html.slice(
      html.indexOf("<figcaption"),
      html.indexOf("</figcaption>"),
    );
    expect(caption).toContain("Error");
    expect(caption).toContain(">8<");
    expect(caption).toContain("Warning");
    expect(caption).toContain(">3<");
    // The row comes before the plot, and a bucket's time has its place held.
    expect(html.indexOf("<figcaption")).toBeLessThan(
      html.indexOf('role="slider"'),
    );
    expect(caption).toContain("invisible");
    expect(html).not.toContain('role="tooltip"');
    expect(html).not.toContain("opacity");
  });

  it("draws a scale of three numbers and five times in muted, never faint", () => {
    const html = chart();
    // 5 and 2 stack to 7: the top is 8 and its half 4.
    expect(html).toMatch(/>8<\/span><span>4<\/span><span[^>]*>0</);
    expect(html.match(/@max-lg:hidden/g)?.length).toBeGreaterThanOrEqual(2);
    expect(html).not.toContain("text-faint");
    expect(html).not.toContain("border-dashed");
  });

  it("draws one series with no colour of its own in ink, and several in the chart order", () => {
    const one = chart({
      series: [
        { key: "a", label: "Events", color: null, points: [1, 2], total: 3 },
      ],
    });
    expect(one).toContain("var(--chart-ink)");
    expect(one).not.toContain("var(--schema-blue)");
    const two = chart({
      series: [
        { key: "a", label: "A", color: null, points: [1, 2], total: 3 },
        { key: "b", label: "B", color: null, points: [2, 1], total: 3 },
      ],
    });
    expect(two).toContain("var(--schema-blue)");
    expect(two).toContain("var(--schema-orange)");
  });

  it("fills under a single line flat, and under none of several", () => {
    const line = (n: number) =>
      chart({
        kind: "line",
        series: Array.from({ length: n }, (_, i) => ({
          key: `s${i}`,
          label: `S${i}`,
          color: "var(--fail)",
          points: [1, 3, 2],
          total: 6,
        })),
      });
    expect(line(1)).toContain(
      "color-mix(in srgb, var(--fail) var(--chart-fill), transparent)",
    );
    expect(line(1)).not.toContain("Gradient");
    expect(line(2)).not.toContain("<polygon");
  });

  it("keeps a lane above the plot only where a marker falls in the time", () => {
    expect(chart()).toContain("padding-top:0");
    expect(
      chart({ markers: [{ at: FROM + 2 * HOUR, label: "web@1.4.0" }] }),
    ).toContain("padding-top:16px");
    expect(
      chart({ markers: [{ at: FROM - HOUR, label: "web@1.3.0" }] }),
    ).toContain("padding-top:0");
  });

  it("says what is missing for the time it covers", () => {
    const none = chart({
      series: [{ key: "a", label: "A", color: null, points: [0, 0], total: 0 }],
    });
    expect(none).toContain("No events in this time.");
    expect(chart({ series: [], noun: "log lines" })).toContain(
      "No log lines in this time.",
    );
    // The sentence alone, at the plot's height: no dashed frame.
    expect(none).not.toContain("border");
    expect(none).toContain("min-height:200px");
  });
});

describe("the scale's top", () => {
  it("is round, with a round half", () => {
    expect(
      [0, 1, 2, 3, 5, 7, 10, 11, 25, 45, 70, 85, 100, 101, 2400].map(niceTop),
    ).toEqual([2, 2, 2, 4, 6, 8, 10, 20, 30, 50, 80, 100, 100, 200, 3000]);
    // Every half is a whole number.
    for (let n = 0; n <= 3000; n++) expect(niceTop(n) % 2).toBe(0);
  });
});

describe("a menu of actions", () => {
  it("is a button that has not opened its list", () => {
    const html = renderToStaticMarkup(
      createElement(ActionMenu, {
        label: "Priority",
        choices: [{ value: "high", label: "High" }],
        onChoose: () => {},
      }),
    );
    expect(html).toContain('aria-haspopup="true"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("High");
  });
});
