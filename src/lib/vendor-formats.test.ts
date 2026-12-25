import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isBetterStack,
  isHeroku,
  isInstatusSummary,
  isSlack,
  parseBetterStack,
  parseHeroku,
  parseInstatus,
  parseSlack,
  parseSorry,
  parseStatusIo,
  sorryOpenNotices,
  statusIoName,
} from "./vendor-formats";

const { answers, unreachable } = vi.hoisted(() => ({
  answers: new Map<string, () => Response>(),
  unreachable: new Set<string>(),
}));
vi.mock("./public-fetch", () => ({
  fetchPublic: vi.fn(async (url: string) => {
    if (unreachable.has(url)) throw new Error("getaddrinfo ENOTFOUND");
    const answer = answers.get(url);
    return answer ? answer() : new Response("not here", { status: 404 });
  }),
}));

/**
 * Fixtures are the platforms' public answers on 2 October 2026, trimmed;
 * the -outage ones are those answers with an outage written in from each
 * platform's documented values, since the live pages were all green.
 */
const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(join(__dirname, "vendor-fixtures", `${name}.json`), "utf8"),
  );

const notUp = (r: {
  components: Array<{ name: string; state: string; group?: string | null }>;
}) =>
  r.components
    .filter((c) => c.state !== "up")
    .map((c) => `${c.group ? `${c.group}/` : ""}${c.name}:${c.state}`);

describe("reading other status page platforms", () => {
  it("reads Instatus, members not group rows, and the incidents' components", () => {
    const r = parseInstatus(
      fixture("instatus-koyeb-summary-outage"),
      fixture("instatus-koyeb-components-outage"),
      "https://status.koyeb.com",
    );
    expect(r.name).toBe("Koyeb");
    expect(r.state).toBe("down");
    expect(notUp(r)).toEqual([
      "Europe/Frankfurt - FRA:down",
      "API:slow",
      "Build / Provisioning:slow",
    ]);
    expect(r.incidents[0]).toEqual({
      name: "Elevated API errors in Frankfurt",
      url: "https://status.koyeb.com/incident/cmg0000000000000000000001",
      components: ["Frankfurt - FRA", "API"],
    });
    const zed = parseInstatus(
      fixture("instatus-zed-summary"),
      fixture("instatus-zed-components"),
      "https://status.zed.dev",
    );
    expect(zed).toMatchObject({ name: "Zed", state: "up", incidents: [] });
    expect(zed.components.length).toBe(5);
  });

  it("tells Instatus's summary.json from Statuspage's", () => {
    expect(isInstatusSummary(fixture("instatus-zed-summary"))).toBe(true);
    expect(isInstatusSummary(fixture("stripe-summary"))).toBe(false);
  });

  it("reads Better Stack, sections as groups, open reports only", () => {
    const r = parseBetterStack(
      fixture("betterstack-polar-index-outage"),
      "https://status.polar.sh",
    );
    expect(r).toMatchObject({ name: "Polar", state: "down" });
    expect(notUp(r)).toEqual([
      "Production/API:down",
      "Production/Checkout:slow",
    ]);
    expect(r.incidents).toEqual([
      {
        name: "API returning 503 errors",
        url: "https://status.polar.sh/incident/1000001",
        components: ["API", "Checkout"],
      },
    ]);
    // Turso's report with no end but resolved is not open.
    const turso = parseBetterStack(
      fixture("betterstack-turso-index"),
      "https://status.turso.tech",
    );
    expect(turso).toMatchObject({ name: "Turso", state: "up", incidents: [] });
    expect(turso.components.every((c) => c.name === c.name.trim())).toBe(true);
    expect(isBetterStack(fixture("instatus-zed-summary"))).toBe(false);
  });

  it("reads Sorry, from the notices read on their own", () => {
    expect(
      sorryOpenNotices(fixture("postmark-notices-present-outage")),
    ).toEqual(["510500"]);
    expect(sorryOpenNotices(fixture("postmark-notices-present"))).toEqual([]);
    const r = parseSorry(
      fixture("postmark-status-outage"),
      fixture("postmark-components-outage"),
      [fixture("postmark-notice-detail-outage")],
      "https://status.postmarkapp.com",
    );
    expect(r).toMatchObject({ name: "Postmark Status", state: "slow" });
    expect(notUp(r)).toContain("API/Sending:slow");
    expect(r.incidents).toEqual([
      expect.objectContaining({
        name: "Delayed Message Delivery",
        components: ["Sending", "Inbound"],
      }),
    ]);
  });

  it("reads status.io, a component's containers as its parts", () => {
    const r = parseStatusIo(
      fixture("gitlab-status-outage"),
      "https://status.gitlab.com",
      "5b36dc6502d06804c08349f7",
      "GitLab",
    );
    expect(r).toMatchObject({ name: "GitLab", state: "down" });
    expect(notUp(r)).toEqual([
      "Git Operations:down",
      "CI/CD - Hosted runners on Linux:slow",
    ]);
    expect(r.incidents[0]).toEqual({
      name: "Git operations failing over SSH",
      url: "https://status.gitlab.com/pages/incident/5b36dc6502d06804c08349f7/6abea6ac2dc48705ab3d9c9e",
      components: ["Git Operations"],
    });
    const neon = parseStatusIo(
      fixture("neon-status"),
      "https://neonstatus.com",
      "6878fc85709daa75be6c7e3c",
      "Neon",
    );
    expect(neon.state).toBe("up");
    expect(
      neon.components.find(
        (c) => c.name === "Database Connectivity (AWS eu-central-1)",
      ),
    ).toMatchObject({ group: "Database Connectivity", state: "up" });
    expect(statusIoName("<title>GitLab System Status</title>")).toBe("GitLab");
    expect(statusIoName("<title>Neon Status</title>")).toBe("Neon");
  });

  it("reads Heroku by its open incidents, never `resolved`", () => {
    const r = parseHeroku(
      fixture("heroku-current-status-outage"),
      "https://status.heroku.com",
    );
    expect(r).toMatchObject({ name: "Heroku", state: "down" });
    expect(notUp(r)).toEqual(["Apps:down", "Tools:slow"]);
    expect(r.incidents).toEqual([
      {
        name: "Heroku Feature Degradation",
        url: "https://status.heroku.com/incidents/2964",
        components: ["Apps", "Tools"],
      },
    ]);
    expect(
      parseHeroku(
        fixture("heroku-current-status"),
        "https://status.heroku.com",
      ),
    ).toMatchObject({ state: "up", incidents: [] });
    expect(isHeroku(fixture("slack-current"))).toBe(false);
  });

  it("reads Slack's services from its open incidents", () => {
    const r = parseSlack(
      fixture("slack-current-outage"),
      "https://status.slack.com",
    );
    expect(r).toMatchObject({ name: "Slack", state: "down" });
    expect(notUp(r)).toEqual([
      "Messaging:down",
      "Huddles:slow",
      "Search:slow",
      "Apps/Integrations/APIs:down",
    ]);
    expect(r.incidents).toHaveLength(3);
    const calm = parseSlack(
      fixture("slack-current"),
      "https://status.slack.com",
    );
    expect(calm).toMatchObject({ state: "up", incidents: [] });
    expect(calm.components).toHaveLength(11);
    expect(isSlack(fixture("heroku-current-status"))).toBe(false);
  });
});

describe("finding a page's platform", () => {
  afterEach(() => {
    answers.clear();
    unreachable.clear();
  });
  const json = (body: unknown, init?: ResponseInit) => () =>
    new Response(JSON.stringify(body), init);

  it("reads an Instatus page that answers summary.json in its own shape", async () => {
    const { fetchVendor } = await import("./vendors");
    const url = "https://status.example-instatus.test";
    answers.set(
      `${url}/api/v2/summary.json`,
      json(fixture("instatus-koyeb-summary-outage")),
    );
    answers.set(
      `${url}/summary.json`,
      json(fixture("instatus-koyeb-summary-outage")),
    );
    answers.set(
      `${url}/v2/components.json`,
      json(fixture("instatus-koyeb-components-outage")),
    );
    expect((await fetchVendor(url)).state).toBe("down");
  });

  it("finds status.io by the page's header, and reads its API", async () => {
    const { fetchVendor } = await import("./vendors");
    const url = "https://status.example-statusio.test";
    answers.set(
      url,
      () =>
        new Response("<title>Example Status</title>", {
          headers: { "x-status-page-id": "5b36dc6502d06804c08349f7" },
        }),
    );
    answers.set(
      "https://api.status.io/1.0/status/5b36dc6502d06804c08349f7",
      json(fixture("gitlab-status-outage")),
    );
    expect(await fetchVendor(url)).toMatchObject({
      name: "Example",
      state: "down",
    });
  });

  it("moves past a refusal, stops at an address that cannot be reached, and says when nothing reads", async () => {
    const { fetchVendor } = await import("./vendors");
    const url = "https://status.example-heroku.test";
    answers.set(
      `${url}/api/v2/summary.json`,
      () => new Response("", { status: 403 }),
    );
    answers.set(
      `${url}/api/v4/current-status`,
      json(fixture("heroku-current-status")),
    );
    expect((await fetchVendor(url)).name).toBe("Heroku");
    await expect(fetchVendor("https://nothing.example.test")).rejects.toThrow(
      "no status feed at that address",
    );
    unreachable.add("https://gone.example.test/api/v2/summary.json");
    await expect(fetchVendor("https://gone.example.test")).rejects.toThrow(
      /ENOTFOUND/,
    );
  });
});
