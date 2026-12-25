import { describe, expect, it } from "vitest";
import {
  ApiError,
  authenticate,
  monitorIdList,
  rateLimited,
  rateRefund,
  reminders,
  retryAfterSeconds,
} from "./api";

describe("rateLimited", () => {
  it("allows 120 a minute by default", () => {
    for (let i = 0; i < 120; i++)
      expect(rateLimited("test:default", 1_000)).toBe(false);
    expect(rateLimited("test:default", 1_000)).toBe(true);
    expect(rateLimited("test:default", 61_000)).toBe(false);
  });

  it("keeps a bucket's own limit and window", () => {
    const own = { limit: 5, windowMs: 10 * 60_000 };
    for (let i = 0; i < 5; i++)
      expect(rateLimited("test:own", 1_000, 1, own)).toBe(false);
    expect(rateLimited("test:own", 1_000, 1, own)).toBe(true);
    // Still inside the ten minutes a minute later, where the default would have reset.
    expect(rateLimited("test:own", 62_000, 1, own)).toBe(true);
    expect(rateLimited("test:own", 1_000 + 10 * 60_000, 1, own)).toBe(false);
  });

  it("says how many whole seconds are left of a bucket's window", () => {
    rateLimited("test:retry", 1_000);
    expect(retryAfterSeconds("test:retry", 1_000)).toBe(60);
    expect(retryAfterSeconds("test:retry", 59_500)).toBe(2);
    expect(retryAfterSeconds("test:retry", 60_999)).toBe(1);
    expect(retryAfterSeconds("test:none", 1_000)).toBe(1);
  });

  it("gives a charge back to the window it was made in, and to no later one", () => {
    const own = { limit: 2, windowMs: 60_000 };
    expect(rateLimited("test:refund", 1_000, 1, own)).toBe(false);
    expect(rateLimited("test:refund", 2_000, 1, own)).toBe(false);
    rateRefund("test:refund", 2_000, own);
    // One was given back, so a second fits again, and a third does not.
    expect(rateLimited("test:refund", 3_000, 1, own)).toBe(false);
    expect(rateLimited("test:refund", 4_000, 1, own)).toBe(true);
    // A new window begins; a refund for a charge made in the old one does nothing.
    expect(rateLimited("test:refund", 70_000, 1, own)).toBe(false);
    rateRefund("test:refund", 4_000, own);
    expect(rateLimited("test:refund", 71_000, 1, own)).toBe(false);
    expect(rateLimited("test:refund", 72_000, 1, own)).toBe(true);
  });
});

describe("monitorIdList", () => {
  it("reads monitorIds, and checkpointIds from bodies written before the rename", () => {
    expect(monitorIdList({ monitorIds: ["a", "b"] })).toEqual(["a", "b"]);
    expect(monitorIdList({ checkpointIds: ["c"] })).toEqual(["c"]);
    // The new name wins when a body sends both.
    expect(monitorIdList({ monitorIds: ["a"], checkpointIds: ["c"] })).toEqual([
      "a",
    ]);
    expect(monitorIdList({})).toBeUndefined();
  });

  it("names the field the body actually sent when it is not a list", () => {
    expect(() => monitorIdList({ checkpointIds: "c" })).toThrow(
      new ApiError(
        400,
        "checkpointIds has to be a list of ids.",
        "bad_request",
      ),
    );
    expect(() => monitorIdList({ monitorIds: 3 })).toThrow(
      "monitorIds has to be a list of ids.",
    );
  });
});

describe("reminders", () => {
  it("reads a window's reminders, and refuses anything else", () => {
    expect(reminders({})).toBeUndefined();
    expect(reminders({ remind: [] })).toEqual({ day: false, hour: false });
    expect(reminders({ remind: ["day", "hour"] })).toEqual({
      day: true,
      hour: true,
    });
    expect(() => reminders({ remind: ["week"] })).toThrow(ApiError);
    expect(() => reminders({ remind: "day" })).toThrow(ApiError);
  });
});

describe("the 401 for a request with no credential", () => {
  it("names both ways to sign in, and where", () => {
    let said: unknown;
    try {
      authenticate(new Request("https://statoss.test/api/v1/pages"));
    } catch (err) {
      said = err;
    }
    expect(said).toBeInstanceOf(ApiError);
    const refusal = said as ApiError;
    expect(refusal.status).toBe(401);
    expect(refusal.message).toBe(
      "Send an API key or an access token as Authorization: Bearer ...",
    );
    expect(refusal.headers?.["www-authenticate"]).toContain(
      "resource_metadata=",
    );
  });
});
