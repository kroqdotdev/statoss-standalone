import { describe, expect, it } from "vitest";
import { MARK_HUES, hueAt, markLetters, markOf } from "./app-mark";

describe("markLetters", () => {
  it("takes the first letter of the first two words", () => {
    expect(markLetters("widgets.example web")).toBe("WW");
    expect(markLetters("widgets.example browser")).toBe("WB");
    expect(markLetters("TIIF Fodbold")).toBe("TF");
    expect(markLetters("Checkout API")).toBe("CA");
    expect(markLetters("billing-worker")).toBe("BW");
  });

  it("takes two letters of a single word", () => {
    expect(markLetters("Anchor")).toBe("AN");
    expect(markLetters("StatOSS")).toBe("ST");
    expect(markLetters("x")).toBe("X");
  });

  it("skips words with no letter or digit and never comes back empty", () => {
    expect(markLetters("  -- api  ")).toBe("AP");
    expect(markLetters("...")).toBe("?");
    expect(markLetters("")).toBe("?");
    expect(markLetters("Ærø færge")).toBe("ÆF");
  });
});

describe("markOf", () => {
  it("is the name's letters on the hue given", () => {
    expect(markOf("Checkout API", "blue")).toEqual({
      letters: "CA",
      hue: "blue",
    });
  });
});

describe("hueAt", () => {
  it("walks the hues and goes round again", () => {
    const hues = Array.from({ length: MARK_HUES.length }, (_, i) => hueAt(i));
    expect(new Set(hues).size).toBe(MARK_HUES.length);
    expect(hueAt(MARK_HUES.length)).toBe(MARK_HUES[0]);
  });

  it("copes with a number that is not one", () => {
    expect(hueAt(Number.NaN)).toBe(MARK_HUES[0]);
    expect(hueAt(-3)).toBe(MARK_HUES[3]);
  });
});
