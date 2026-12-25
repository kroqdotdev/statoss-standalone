import { createElement, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { MenuItem } from "@/components/app/Menu";
import { PageRow } from "./PageRow";

// The row only hands its menu to ContextRow; the menu is what is read.
vi.mock("@/components/app/Menu", () => ({ ContextRow: "li" }));

describe("PageRow", () => {
  it("adds Copy address to the menu", () => {
    const el = PageRow({
      items: [{ label: "Open", href: "/app/p1" }],
      label: "More for Acme",
      address: "https://acme.statoss.test",
      children: createElement("span"),
    }) as ReactElement<{ items: MenuItem[] }>;
    const items = el.props.items;
    expect(items.map((i) => ("label" in i ? i.label : null))).toEqual([
      "Open",
      "Copy address",
    ]);
  });
});
