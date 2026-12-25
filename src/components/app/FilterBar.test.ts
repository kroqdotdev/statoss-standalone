import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FilterBar } from "./FilterBar";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: () => undefined }),
  usePathname: () => "/app/issues",
  useSearchParams: () => new URLSearchParams(),
}));

type Props = ComponentProps<typeof FilterBar>;

const BASE: Props = {
  filter: { apps: "all", env: null, range: "14d" },
  apps: [],
  environments: ["production", "staging"],
};

function draw(over: Partial<Props> = {}): string {
  return renderToStaticMarkup(createElement(FilterBar, { ...BASE, ...over }));
}

/** What the "Filters" control says, its parts apart; null with no control. */
function control(html: string): string | null {
  const m = /<summary[^>]*>([\s\S]*?)<\/summary>/.exec(html);
  if (!m) return null;
  return m[1]
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<span aria-hidden="true"[\s\S]*?<\/span>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

describe("the filter bar on a phone", () => {
  it("folds nothing unless a list asks for it", () => {
    const html = draw();
    expect(control(html)).toBeNull();
    expect(html).not.toContain("max-sm:");
    // The environment and the range are on the page as they were.
    expect(html).toContain('id="filter-env"');
    expect(html).toContain('role="radiogroup"');
  });

  it("says the range, and counts nothing at the defaults", () => {
    const html = draw({ behind: [] });
    expect(control(html)).toBe("Filters 14d");
    // Its controls are laid out by the row it is in, and the folded ones
    // are still in the document, where a form and a reader find them.
    expect(html).toContain("max-sm:contents");
    expect(html).toContain('id="filter-env"');
    expect(html).toContain('role="radiogroup"');
  });

  it("counts what differs from its default, the list's own among them", () => {
    expect(
      control(
        draw({
          filter: { apps: "all", env: "production", range: "24h" },
          behind: ["First seen"],
        }),
      ),
    ).toBe("Filters 3 24h, production, First seen");
    // The usual range is said and not counted; the apps are not behind it.
    expect(
      control(
        draw({
          filter: { apps: "my", env: "staging", range: "14d" },
          behind: [],
        }),
      ),
    ).toBe("Filters 1 14d, staging");
  });

  it("counts an area's own range against that area's usual one", () => {
    const ranges = { options: ["15m", "24h", "7d"], fallback: "24h" };
    expect(
      control(draw({ behind: [], ranges: { ...ranges, current: "24h" } })),
    ).toBe("Filters 24h");
    expect(
      control(draw({ behind: [], ranges: { ...ranges, current: "7d" } })),
    ).toBe("Filters 1 7d");
  });

  it("says no range under a window of the page's own", () => {
    expect(control(draw({ behind: ["Warning"], windowed: true }))).toBe(
      "Filters 1 Warning",
    );
    expect(
      control(
        draw({
          behind: [],
          ranges: { options: ["24h", "7d"], fallback: "24h", current: null },
        }),
      ),
    ).toBe("Filters");
  });
});
