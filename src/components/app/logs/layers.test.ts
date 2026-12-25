import { describe, expect, it } from "vitest";
import { inertBehind, type LayerNode } from "./layers";

/** A tree of plain nodes, as inertBehind reads the DOM. */
function node(
  tagName: string,
  children: LayerNode[] = [],
  inert = false,
): LayerNode {
  const n: LayerNode = { tagName, parentElement: null, children, inert };
  for (const c of children) c.parentElement = n;
  return n;
}

describe("a modal layer on a phone", () => {
  it("makes everything inert but the layer and what holds it, then lets go", () => {
    const panel = node("DIV");
    const list = node("UL");
    const area = node("DIV", [list, panel]);
    const rail = node("NAV");
    const main = node("MAIN", [area]);
    const shell = node("DIV", [rail, main]);
    const chat = node("DIV");
    const script = node("SCRIPT");
    const banner = node("DIV", [], true);
    const body = node("BODY", [shell, chat, script, banner]);
    const html = node("HTML", [body]);

    const letGo = inertBehind(panel, body);
    expect([list, rail, chat].map((n) => n.inert)).toEqual([true, true, true]);
    // The layer and its holders stay live; scripts are left alone.
    expect([panel, area, main, shell, script].map((n) => n.inert)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(html.inert).toBe(false);

    letGo();
    expect([list, rail, chat].map((n) => n.inert)).toEqual([
      false,
      false,
      false,
    ]);
    // What was inert before stays so.
    expect(banner.inert).toBe(true);
  });
});
