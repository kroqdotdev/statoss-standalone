import { describe, expect, it } from "vitest";
import {
  CUSTOM_CSS_MAX,
  FOOTER_LINKS_MAX,
  readCustomCss,
  readFooterLinks,
} from "./page-customization";

describe("readCustomCss", () => {
  it("keeps CSS and stores nothing for an empty field", () => {
    expect(readCustomCss("  .x { color: red }\r\n")).toEqual({
      value: ".x { color: red }",
    });
    expect(readCustomCss("   ")).toEqual({ value: null });
  });

  it("refuses anything that could end the style element", () => {
    for (const css of [
      "</style><script>alert(1)</script>",
      "</STYLE >",
      "a::after { content: '<' }",
      "<!-- x -->",
    ])
      expect(readCustomCss(css)).toHaveProperty("error");
    expect(readCustomCss("a > b { color: red }")).toEqual({
      value: "a > b { color: red }",
    });
  });

  it("refuses CSS past the size limit", () => {
    expect(readCustomCss("a".repeat(CUSTOM_CSS_MAX))).toHaveProperty("value");
    expect(readCustomCss("a".repeat(CUSTOM_CSS_MAX + 1))).toHaveProperty(
      "error",
    );
  });
});

describe("readFooterLinks", () => {
  it("keeps filled rows in order and skips empty ones", () => {
    expect(
      readFooterLinks([
        { label: " Home ", url: " https://example.com " },
        { label: "", url: "" },
        { label: "Mail us", url: "mailto:help@example.com" },
      ]),
    ).toEqual({
      value: [
        { label: "Home", url: "https://example.com" },
        { label: "Mail us", url: "mailto:help@example.com" },
      ],
    });
  });

  it("refuses a half-filled row, an address of another kind, and too many", () => {
    expect(readFooterLinks([{ label: "Home", url: "" }])).toHaveProperty(
      "error",
    );
    expect(
      readFooterLinks([{ label: "", url: "https://example.com" }]),
    ).toHaveProperty("error");
    expect(
      readFooterLinks([{ label: "x", url: "javascript:alert(1)" }]),
    ).toHaveProperty("error");
    expect(
      readFooterLinks([{ label: "x", url: "example.com" }]),
    ).toHaveProperty("error");
    const many = Array.from({ length: FOOTER_LINKS_MAX + 1 }, (_, i) => ({
      label: `L${i}`,
      url: `https://example.com/${i}`,
    }));
    expect(readFooterLinks(many)).toHaveProperty("error");
    expect(readFooterLinks(many.slice(0, FOOTER_LINKS_MAX))).toHaveProperty(
      "value",
    );
  });
});
