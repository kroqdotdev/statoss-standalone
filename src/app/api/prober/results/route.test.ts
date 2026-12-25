import { describe, expect, it, vi } from "vitest";

const submitResults = vi.fn((results: unknown[]) => results.length);
vi.mock("@/lib/prober", () => ({
  authorizeProber: () => true,
  submitResults: (results: unknown[]) => submitResults(results),
}));

const { POST } = await import("./route");

function post(results: unknown[]) {
  return POST(
    new Request("https://statoss.test/api/prober/results?name=iad", {
      method: "POST",
      body: JSON.stringify({ results }),
    }),
  );
}

const outcome = {
  ok: true,
  statusCode: 200,
  latencyMs: 120,
  error: null,
};

describe("a prober's results", () => {
  it("takes the phases and the address, and results from probers that send neither", async () => {
    submitResults.mockClear();
    const res = await post([
      {
        id: "a",
        outcome: {
          ...outcome,
          timing: { dnsMs: 4, connectMs: 30, tlsMs: 40, firstByteMs: 46 },
          address: "2606:4700::1",
        },
      },
      { id: "b", outcome },
    ]);
    expect(await res.json()).toEqual({ accepted: 2, dropped: 0 });
    expect(submitResults.mock.calls[0][0]).toMatchObject([
      { id: "a", outcome: { timing: { tlsMs: 40 }, address: "2606:4700::1" } },
      { id: "b" },
    ]);
  });

  it("drops a result that does not read and keeps the rest of the post", async () => {
    submitResults.mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await post([
      { id: "bad", outcome: { ...outcome, latencyMs: -3 } },
      { id: "good", outcome },
    ]);
    expect(await res.json()).toEqual({ accepted: 1, dropped: 1 });
    expect(submitResults.mock.calls[0][0]).toMatchObject([{ id: "good" }]);
    warn.mockRestore();
  });

  it("still refuses a body that is not a list of results", async () => {
    const res = await POST(
      new Request("https://statoss.test/api/prober/results", {
        method: "POST",
        body: JSON.stringify({ nope: true }),
      }),
    );
    expect(res.status).toBe(400);
  });
});
