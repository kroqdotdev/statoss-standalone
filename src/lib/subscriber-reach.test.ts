import { describe, expect, it } from "vitest";
import { reachLine, type Follower } from "./subscriber-reach";

const followers: Follower[] = [
  { kind: "email", monitorIds: null },
  { kind: "email", monitorIds: null },
  { kind: "email", monitorIds: ["api", "checkout"] },
  { kind: "email", monitorIds: ["dashboard"] },
  { kind: "webhook", monitorIds: null },
  { kind: "slack", monitorIds: ["api"] },
];

describe("who an incident reaches", () => {
  it("counts each kind, and only those who follow a named monitor", () => {
    expect(reachLine(followers, [])).toBe(
      "Sends to 4 email subscribers, 1 webhook and 1 Slack channel.",
    );
    expect(reachLine(followers, ["checkout"])).toBe(
      "Sends to 3 email subscribers and 1 webhook.",
    );
    expect(reachLine(followers, ["api"])).toBe(
      "Sends to 3 email subscribers, 1 webhook and 1 Slack channel.",
    );
  });

  it("says so when nobody would hear", () => {
    expect(reachLine(null, [])).toBe(
      "Subscriptions are turned off on this server.",
    );
    expect(reachLine([], [])).toBe("No subscribers yet.");
    expect(
      reachLine([{ kind: "email", monitorIds: ["api"] }], ["dashboard"]),
    ).toBe("None of the subscribers follow these monitors.");
    expect(reachLine([{ kind: "email", monitorIds: null }], [])).toBe(
      "Sends to 1 email subscriber.",
    );
    expect(
      reachLine(
        [
          { kind: "discord", monitorIds: null },
          { kind: "discord", monitorIds: null },
          { kind: "teams", monitorIds: null },
        ],
        [],
      ),
    ).toBe("Sends to 2 Discord channels and 1 Teams channel.");
  });
});
