import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LocalTime, LocalWindow } from "./LocalTime";

const T = Date.UTC(2026, 9, 5, 4, 0, 10);

describe("times on the page", () => {
  it("write a time in the fallback zone", () => {
    const html = renderToStaticMarkup(
      createElement(LocalTime, { ts: T, style: "clock" }),
    );
    expect(html).toContain('dateTime="2026-10-05T04:00:10.000Z"');
    expect(html).toContain(">04:00<");
  });

  it("say a time is not known rather than take the page down", () => {
    for (const ts of [17911728102059548e2, Number.NaN, Infinity])
      expect(
        renderToStaticMarkup(createElement(LocalTime, { ts, style: "when" })),
      ).toBe("<span>Not known</span>");
    expect(
      renderToStaticMarkup(
        createElement(LocalWindow, { from: T, to: Number.NaN, now: T }),
      ),
    ).toBe("<span>Not known</span>");
  });
});
