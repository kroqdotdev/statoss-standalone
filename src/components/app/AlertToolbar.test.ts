import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AlertProjectPicker } from "./AlertToolbar";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: () => undefined }),
}));

describe("AlertProjectPicker", () => {
  it("reads a page under a project out with whose it is", () => {
    const html = renderToStaticMarkup(
      createElement(AlertProjectPicker, {
        state: "",
        picker: {
          label: "Project",
          current: "",
          options: [
            { value: "", label: "All projects", inner: false },
            { value: "project:shop", label: "Shop", inner: false },
            {
              value: "page:shop-eu",
              label: "Shop",
              inner: true,
              project: "Shop",
            },
            { value: "page:loose", label: "Loose", inner: false },
          ],
        },
      }),
    );
    expect(html).toContain(
      '<option value="page:shop-eu" aria-label="Shop, status page of Shop">',
    );
    // Only the pages set in under a project say so.
    expect(html.match(/aria-label=/g)).toHaveLength(1);
    expect(html).toContain('<option value="project:shop">Shop</option>');
  });

  it("draws nothing with nothing to pick", () => {
    expect(
      renderToStaticMarkup(
        createElement(AlertProjectPicker, { picker: null, state: "" }),
      ),
    ).toBe("");
  });
});
