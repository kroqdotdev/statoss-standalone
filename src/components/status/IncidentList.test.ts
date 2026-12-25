import { describe, expect, it } from "vitest";
import { postmortemBlocks } from "./IncidentList";

describe("postmortemBlocks", () => {
  it("reads a short line on its own as a heading", () => {
    expect(postmortemBlocks("Cause\n\nThe disk was full.")).toEqual([
      { heading: true, text: "Cause" },
      { heading: false, text: "The disk was full." },
    ]);
  });

  it("reads a line that starts with # as a heading, without the mark", () => {
    expect(
      postmortemBlocks(
        "# What happened?\nThe disk was full.\n\n## Why\n\nLogs.",
      ),
    ).toEqual([
      { heading: true, text: "What happened?" },
      { heading: false, text: "The disk was full." },
      { heading: true, text: "Why" },
      { heading: false, text: "Logs." },
    ]);
  });

  it("leaves a single line and a # inside a line alone", () => {
    expect(postmortemBlocks("Fixed in #42")).toEqual([
      { heading: false, text: "Fixed in #42" },
    ]);
  });
});
