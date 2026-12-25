import { afterEach, describe, expect, it, vi } from "vitest";

// The address guard resolves names; these tests only count requests.
vi.mock("../../prober/net.mjs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../prober/net.mjs")>()),
  assertPublicUrl: async () => {},
}));

const { fetchVendor } = await import("./vendors");

const STATUS_JSON = {
  page: {
    name: "Acme",
    url: "https://status.acme.test",
    status: "operational",
  },
  monitors: [{ name: "API", status: "up" }],
  incidents: [],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a vendor's format", () => {
  it("is asked first once known, and asked afresh when it stops answering", async () => {
    const asked: string[] = [];
    let statusJson = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        asked.push(new URL(url).pathname);
        if (url.endsWith("/status.json") && statusJson)
          return new Response(JSON.stringify(STATUS_JSON), { status: 200 });
        return new Response("not here", { status: 404 });
      }),
    );
    const url = "https://status.acme.test";
    // Statuspage, then Instatus, then StatOSS, which answers.
    const untilStatoss = [
      "/api/v2/summary.json",
      "/summary.json",
      "/status.json",
    ];
    await fetchVendor(url);
    expect(asked).toEqual(untilStatoss);
    asked.length = 0;
    await fetchVendor(url);
    expect(asked).toEqual(["/status.json"]);
    asked.length = 0;
    statusJson = false;
    await expect(fetchVendor(url)).rejects.toThrow("no status feed");
    // The remembered one first, then every other platform once.
    expect(asked).toEqual([
      "/status.json",
      "/api/v2/summary.json",
      "/summary.json",
      "/index.json",
      "/",
      "/api/v1/status",
      "/api/v4/current-status",
      "/api/v2.0.0/current",
    ]);
    asked.length = 0;
    statusJson = true;
    await fetchVendor(url);
    expect(asked).toEqual(untilStatoss);
  });
});

describe("a vendor that changes platform", () => {
  it("is read in the other format when the remembered one breaks", async () => {
    let movedToStatuspage = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/status.json"))
          return movedToStatuspage
            ? new Response("forbidden", { status: 403 })
            : new Response(JSON.stringify(STATUS_JSON), { status: 200 });
        if (movedToStatuspage)
          return new Response(
            JSON.stringify({
              page: { name: "Acme" },
              status: { indicator: "none" },
              components: [],
              incidents: [],
            }),
            { status: 200 },
          );
        return new Response("not here", { status: 404 });
      }),
    );
    const url = "https://moved.acme.test";
    expect((await fetchVendor(url)).name).toBe("Acme");
    movedToStatuspage = true;
    const reading = await fetchVendor(url);
    expect(reading.state).toBe("up");
  });
});
