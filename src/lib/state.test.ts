import { describe, expect, it } from "vitest";
import {
  applyResult,
  overallStatus,
  ownOf,
  pageOverall,
  type MonitorState,
} from "./state";

const UP: MonitorState = {
  status: "up",
  consecutiveFails: 0,
  consecutiveSlow: 0,
  since: 100,
};

describe("applyResult", () => {
  it("starts unknown monitors as up without a transition", () => {
    const { next, transition } = applyResult(undefined, true, 1000);
    expect(next).toEqual({
      status: "up",
      consecutiveFails: 0,
      consecutiveSlow: 0,
      since: 1000,
    });
    expect(transition).toBeNull();
  });

  it("keeps status up after a single failure", () => {
    const { next, transition } = applyResult(UP, false, 2000);
    expect(next).toEqual({
      status: "up",
      consecutiveFails: 1,
      consecutiveSlow: 0,
      since: 100,
    });
    expect(transition).toBeNull();
  });

  it("goes down on the second consecutive failure", () => {
    const afterOne = applyResult(UP, false, 2000).next;
    const { next, transition } = applyResult(afterOne, false, 3000);
    expect(next).toEqual({
      status: "down",
      consecutiveFails: 2,
      consecutiveSlow: 0,
      since: 3000,
    });
    expect(transition).toBe("went-down");
  });

  it("stays down without re-firing the transition", () => {
    const down: MonitorState = {
      status: "down",
      consecutiveFails: 2,
      consecutiveSlow: 0,
      since: 3000,
    };
    const { next, transition } = applyResult(down, false, 4000);
    expect(next).toEqual({
      status: "down",
      consecutiveFails: 3,
      consecutiveSlow: 0,
      since: 3000,
    });
    expect(transition).toBeNull();
  });

  it("recovers on the first success", () => {
    const down: MonitorState = {
      status: "down",
      consecutiveFails: 5,
      consecutiveSlow: 0,
      since: 3000,
    };
    const { next, transition } = applyResult(down, true, 9000);
    expect(next).toEqual({
      status: "up",
      consecutiveFails: 0,
      consecutiveSlow: 0,
      since: 9000,
    });
    expect(transition).toBe("recovered");
  });

  it("resets the fail counter on success while up", () => {
    const flaky: MonitorState = {
      status: "up",
      consecutiveFails: 1,
      consecutiveSlow: 0,
      since: 100,
    };
    const { next, transition } = applyResult(flaky, true, 5000);
    expect(next).toEqual({
      status: "up",
      consecutiveFails: 0,
      consecutiveSlow: 0,
      since: 100,
    });
    expect(transition).toBeNull();
  });

  it("first-ever check failing does not immediately alert", () => {
    const { next, transition } = applyResult(undefined, false, 1000);
    expect(next).toEqual({
      status: "up",
      consecutiveFails: 1,
      consecutiveSlow: 0,
      since: 1000,
    });
    expect(transition).toBeNull();
  });

  it("turns slow after two slow successes and back after one fast one", () => {
    const one = applyResult(UP, { ok: true, slow: true }, 2000);
    expect(one.next.status).toBe("up");
    expect(one.transition).toBeNull();
    const two = applyResult(one.next, { ok: true, slow: true }, 3000);
    expect(two.next).toEqual({
      status: "slow",
      consecutiveFails: 0,
      consecutiveSlow: 2,
      since: 3000,
    });
    expect(two.transition).toBe("went-slow");
    const three = applyResult(two.next, { ok: true, slow: true }, 4000);
    expect(three.transition).toBeNull();
    const back = applyResult(three.next, { ok: true, slow: false }, 5000);
    expect(back.next.status).toBe("up");
    expect(back.next.since).toBe(5000);
    expect(back.transition).toBe("back-to-normal");
  });

  it("lets a success with no word on speed neither start nor end a slow spell", () => {
    const one = applyResult(UP, { ok: true, slow: true }, 2000);
    const quiet = applyResult(one.next, { ok: true, slow: null }, 2500);
    expect(quiet.next).toEqual(one.next);
    expect(quiet.transition).toBeNull();
    const two = applyResult(quiet.next, { ok: true, slow: true }, 3000);
    expect(two.transition).toBe("went-slow");
    const still = applyResult(two.next, { ok: true, slow: null }, 3500);
    expect(still.next.status).toBe("slow");
    expect(still.transition).toBeNull();
    const down: MonitorState = {
      status: "down",
      consecutiveFails: 2,
      consecutiveSlow: 0,
      since: 100,
    };
    expect(applyResult(down, { ok: true, slow: null }, 200)).toMatchObject({
      next: { status: "up", consecutiveSlow: 0 },
      transition: "recovered",
    });
  });

  it("goes down from slow, and comes back up (not slow) from down", () => {
    const slow: MonitorState = {
      status: "slow",
      consecutiveFails: 0,
      consecutiveSlow: 4,
      since: 100,
    };
    const one = applyResult(slow, false, 200);
    expect(one.next.status).toBe("slow");
    const two = applyResult(one.next, false, 300);
    expect(two.next.status).toBe("down");
    expect(two.transition).toBe("went-down");
    const back = applyResult(two.next, { ok: true, slow: true }, 400);
    expect(back.next.status).toBe("up");
    expect(back.next.consecutiveSlow).toBe(1);
    expect(back.transition).toBe("recovered");
  });
});

describe("overallStatus", () => {
  it("is operational when every monitor is up, unknown when there are none", () => {
    expect(overallStatus(["up", "up"])).toBe("operational");
    expect(overallStatus([])).toBe("unknown");
  });

  it("is partial when some are down", () => {
    expect(overallStatus(["up", "down"])).toBe("partial");
  });

  it("is major when all are down", () => {
    expect(overallStatus(["down", "down"])).toBe("major");
  });

  it("is unknown until any monitor has been checked", () => {
    expect(overallStatus(["unknown", "unknown"])).toBe("unknown");
  });

  it("is degraded when something is slow and nothing is down", () => {
    expect(overallStatus(["up", "slow"])).toBe("degraded");
    expect(overallStatus(["down", "slow"])).toBe("partial");
  });

  it("ignores unchecked monitors once others are known", () => {
    expect(overallStatus(["up", "unknown"])).toBe("operational");
    expect(overallStatus(["down", "unknown"])).toBe("major");
    expect(overallStatus(["down", "up", "unknown"])).toBe("partial");
  });
});

describe("pageOverall", () => {
  it("lets an open incident outrank green monitors, but never soften red ones", () => {
    expect(pageOverall(["up", "up"], [])).toBe("operational");
    expect(pageOverall(["up", "up"], ["none"])).toBe("operational");
    expect(pageOverall(["up", "up"], ["degraded"])).toBe("degraded");
    expect(pageOverall(["up", "up"], ["partial", "degraded"])).toBe("partial");
    expect(pageOverall(["up"], ["major"])).toBe("major");
    expect(pageOverall(["down", "up"], ["degraded"])).toBe("partial");
    expect(pageOverall(["unknown"], ["partial"])).toBe("partial");
    expect(pageOverall([], [])).toBe("unknown");
  });
});

describe("ownOf", () => {
  it("leaves vendors out of a page's own status, unless vendors are all there is", () => {
    const items = [
      { id: "api", vendor: false },
      { id: "github", vendor: true },
    ];
    expect(ownOf(items, (i) => i.vendor).map((i) => i.id)).toEqual(["api"]);
    expect(ownOf([items[1]], (i) => i.vendor).map((i) => i.id)).toEqual([
      "github",
    ]);
    // The owner's switch: vendors count like anything else.
    expect(ownOf(items, (i) => i.vendor, true)).toHaveLength(2);
  });
});
