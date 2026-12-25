import { describe, expect, it } from "vitest";
import { generateSlug, randomTail } from "./slug-generate";
import { slugProblem } from "./slug";

describe("generateSlug", () => {
  it("is the name as a label plus a four character tail", () => {
    const slug = generateSlug("Northwind Traders");
    expect(slug).toMatch(/^northwind-traders-[a-hj-kmnp-z2-9]{4}$/);
    expect(slugProblem(slug)).toBeNull();
  });

  it("falls back to a generic label for names with nothing usable", () => {
    expect(generateSlug("!!!")).toMatch(/^page-[a-hj-kmnp-z2-9]{4}$/);
  });

  it("stays within the slug length limit for long names", () => {
    const slug = generateSlug("x".repeat(80));
    expect(slug.length).toBeLessThanOrEqual(40);
    expect(slugProblem(slug)).toBeNull();
  });

  it("uses no confusable characters in the tail", () => {
    for (let i = 0; i < 200; i++) expect(randomTail()).not.toMatch(/[ilo01]/);
  });
});
