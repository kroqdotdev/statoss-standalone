import { describe, expect, it } from "vitest";
import {
  NAV_GAP_REM,
  NAV_ROW_REM,
  navHeightRem,
  stickyAsideCss,
} from "./nav-size";
import { DOCS_GROUPS } from "./sections";

/** The sidebar's height: the whole list fits a short window, and sticks only where it fits. */

/** What the launch lists: twenty entries in seven groups. */
const launch = [4, 5, 3, 1, 2, 2, 3].map((n) => ({
  sections: Array.from({ length: n }),
}));

describe("the sidebar's height", () => {
  it("fits the docs' entries in a window 900px tall, with room to stick", () => {
    // The list, the 2rem it sticks below and 1rem of air, against 900px.
    expect(navHeightRem(launch) + 3).toBeLessThanOrEqual(800 / 16);
    expect(navHeightRem(DOCS_GROUPS) + 3).toBeLessThanOrEqual(900 / 16);
  });

  it("is a row for every title and page and a gap between groups", () => {
    expect(navHeightRem([])).toBe(0);
    expect(navHeightRem(launch)).toBe((7 + 20) * NAV_ROW_REM + 6 * NAV_GAP_REM);
  });

  it("sticks the sidebar only in a window as tall as the list, and not on a touch screen", () => {
    const css = stickyAsideCss(launch);
    expect(css).toContain("(pointer: fine)");
    expect(css).toContain("[data-docs-aside]");
    expect(css).toContain(`(min-height: ${navHeightRem(launch) + 3}rem)`);
    // A shorter list needs a shorter window.
    expect(stickyAsideCss(launch.slice(1))).not.toBe(css);
  });
});
