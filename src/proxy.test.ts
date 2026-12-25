import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { intakeHost, intakePath, isOwnHost, proxy, readable } from "./proxy";

function req(url: string, method = "GET", host = "statoss.test") {
  return new NextRequest(new URL(url, "https://x"), {
    method,
    headers: { host },
  });
}

describe("proxy in read-only mode", () => {
  afterEach(() => {
    delete process.env.READ_ONLY;
    delete process.env.APP_HOST;
  });

  it("lets public pages, feeds and the health check through", () => {
    expect(readable(req("/"), true)).toBe(true);
    expect(readable(req("/s/acme/status.json"), true)).toBe(true);
    expect(readable(req("/api/health"), true)).toBe(true);
    expect(readable(req("/", "GET", "acme.statoss.test"), false)).toBe(true);
    expect(readable(req("/badge.svg", "GET", "acme.statoss.test"), false)).toBe(
      true,
    );
  });

  it("refuses sign-in, the dashboard, partners and anything that writes", () => {
    expect(readable(req("/app"), true)).toBe(false);
    expect(readable(req("/app/x/settings"), true)).toBe(false);
    expect(readable(req("/login"), true)).toBe(false);
    expect(readable(req("/api/auth/get-session"), true)).toBe(false);
    expect(readable(req("/api/prober/jobs"), true)).toBe(false);
    expect(readable(req("/heartbeat/abc"), true)).toBe(false);
    // An MCP client's sign-in writes; the discovery documents only read.
    expect(readable(req("/oauth/authorize?client_id=x"), true)).toBe(false);
    expect(readable(req("/oauth/token", "POST"), true)).toBe(false);
    expect(readable(req("/.well-known/oauth-authorization-server"), true)).toBe(
      true,
    );
    expect(readable(req("/s/acme/subscribe", "POST"), true)).toBe(false);
    expect(readable(req("/confirm", "GET", "acme.statoss.test"), false)).toBe(
      false,
    );
    // A private page's viewer: single sign-on, and the hand-over after it.
    expect(readable(req("/api/viewers/sso?page=p"), true)).toBe(false);
    expect(readable(req("/s/acme/unlock?handoff=t"), true)).toBe(false);
    expect(
      readable(req("/unlock?handoff=t", "GET", "acme.statoss.test"), false),
    ).toBe(false);
    expect(
      readable(req("/unlock?link=t", "GET", "acme.statoss.test"), false),
    ).toBe(true);
  });

  it("answers 503 with a retry hint when read-only, and passes otherwise", () => {
    process.env.READ_ONLY = "1";
    process.env.APP_HOST = "statoss.test";
    const refused = proxy(req("/app"));
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("30");
    expect(proxy(req("/")).status).toBe(200);
    // The front page's MCP endpoint takes POST and only reads.
    expect(proxy(req("/mcp", "POST")).status).toBe(200);
    expect(proxy(req("/confirm")).status).toBe(503);
    delete process.env.READ_ONLY;
    expect(proxy(req("/app")).status).toBe(200);
  });
});

describe("proxy on the app's own host", () => {
  beforeEach(() => {
    process.env.APP_HOST = "statoss.test";
  });
  afterEach(() => {
    delete process.env.APP_HOST;
    delete process.env.APP_URL;
  });

  const rewrite = (path: string, host = "statoss.test") =>
    proxy(req(path, "GET", host)).headers.get("x-middleware-rewrite");

  it("hands the root and the paths next to a page to the front page", () => {
    expect(rewrite("/")).toBe("https://x/host/_app");
    expect(rewrite("/?range=7d")).toBe("https://x/host/_app?range=7d");
    for (const path of [
      "/status.json",
      "/badge.svg",
      "/badge.json",
      "/feed.xml",
      "/feed.atom",
      "/maintenance.ics",
      "/widget.js",
      "/deploys",
      "/history",
      "/incidents/abc_123",
      "/llms.txt",
      "/mcp",
    ])
      expect(rewrite(path)).toBe(`https://x/host/_app${path}`);
  });

  it("leaves the app's own paths alone", () => {
    for (const path of ["/app", "/docs", "/s/acme", "/unsubscribe", "/login"])
      expect(rewrite(path)).toBeNull();
  });

  it("takes a heartbeat at its old address", () => {
    expect(rewrite("/heartbeat/tok_1")).toBe("https://x/api/heartbeat/tok_1");
    expect(rewrite("/heartbeat/tok_1", "status.acme.com")).toBe(
      "https://x/api/heartbeat/tok_1",
    );
  });

  it("counts localhost and IP addresses as its own", () => {
    for (const host of [
      "localhost:3000",
      "127.0.0.1",
      "10.0.0.5:3000",
      "[::1]:3000",
    ])
      expect(isOwnHost(host)).toBe(true);
    expect(isOwnHost("status.acme.com")).toBe(false);
    expect(rewrite("/app", "192.168.1.20:3000")).toBeNull();
    expect(rewrite("/", "192.168.1.20:3000")).toBe("https://x/host/_app");
  });

  it("reads its address from APP_URL when APP_HOST is not set", () => {
    delete process.env.APP_HOST;
    process.env.APP_URL = "https://status.example.org";
    expect(isOwnHost("status.example.org")).toBe(true);
    expect(isOwnHost("other.example.org")).toBe(false);
  });

  it("never treats a status page or an API answer as private by default", () => {
    for (const path of ["/s/acme", "/s/acme/status.json", "/api/v1/pages"])
      expect(proxy(req(path)).headers.get("cache-control")).toBeNull();
  });
});

describe("proxy on a page's own host", () => {
  beforeEach(() => {
    process.env.APP_HOST = "statoss.test";
  });
  afterEach(() => {
    delete process.env.APP_HOST;
  });

  const on = (path: string) => proxy(req(path, "GET", "status.acme.com"));

  it("serves an incident's page and the history under the page", () => {
    expect(on("/incidents/abc_123-X").headers.get("x-middleware-rewrite")).toBe(
      "https://x/host/status.acme.com/incidents/abc_123-X",
    );
    expect(on("/history?page=1").headers.get("x-middleware-rewrite")).toBe(
      "https://x/host/status.acme.com/history?page=1",
    );
  });

  it("answers anything else under /incidents with a 404", () => {
    expect(on("/incidents").status).toBe(404);
    expect(on("/incidents/a/b").status).toBe(404);
    expect(on("/incidents/../app").status).toBe(404);
  });
});

describe("the intake host", () => {
  beforeEach(() => {
    process.env.ROOT_DOMAIN = "statoss.test";
  });
  afterEach(() => {
    delete process.env.ROOT_DOMAIN;
    delete process.env.READ_ONLY;
  });

  it("maps PagerDuty's and Opsgenie's paths onto the intake routes", () => {
    expect(intakePath("/v2/enqueue")).toBe("/api/intake/pagerduty/v2/enqueue");
    expect(intakePath("/v2/enqueue/")).toBe("/api/intake/pagerduty/v2/enqueue");
    expect(intakePath("/v2/change/enqueue")).toBe(
      "/api/intake/pagerduty/v2/change/enqueue",
    );
    expect(intakePath("/generic/2010-04-15/create_event.json")).toBe(
      "/api/intake/pagerduty/v1",
    );
    expect(intakePath("/v2/alerts")).toBe("/api/intake/opsgenie/v2/alerts");
    expect(intakePath("/v2/alerts/abc/close")).toBe(
      "/api/intake/opsgenie/v2/alerts/abc/close",
    );
    expect(intakePath("/v2/alerts/requests/r1")).toBe(
      "/api/intake/opsgenie/v2/alerts/requests/r1",
    );
    expect(intakePath("/v2/heartbeats/backup/ping")).toBe(
      "/api/intake/opsgenie/v2/heartbeats/backup/ping",
    );
    expect(intakePath("/sentry/abc")).toBe("/api/intake/sentry/abc");
    expect(intakePath("/app")).toBeNull();
    expect(intakePath("/v2/heartbeats/backup")).toBeNull();
  });

  it("rewrites api.<root> there, before a status page or read-only mode could take it", () => {
    process.env.READ_ONLY = "1";
    const res = proxy(req("/v2/enqueue", "POST", "api.statoss.test"));
    expect(res.headers.get("x-middleware-rewrite")).toBe(
      "https://x/api/intake/pagerduty/v2/enqueue",
    );
    const other = proxy(req("/status.json", "GET", "api.statoss.test"));
    expect(other.status).toBe(404);
  });

  it("is a page host like any other without a root domain", () => {
    delete process.env.ROOT_DOMAIN;
    expect(intakeHost()).toBeNull();
  });

  it("keeps read-only mode from taking alerts on the app's own host", () => {
    expect(
      readable(req("/api/intake/opsgenie/v2/heartbeats/x/ping"), true),
    ).toBe(false);
    expect(readable(req("/alerts/act/token"), true)).toBe(false);
  });
});

describe("trailing slashes", () => {
  it("drops a trailing slash with a 308, keeping the query", () => {
    const res = proxy(req("/about/?a=1"));
    expect(res.status).toBe(308);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/about");
    expect(new URL(res.headers.get("location")!).search).toBe("?a=1");
    expect(
      new URL(proxy(req("/docs//", "POST")).headers.get("location")!).pathname,
    ).toBe("/docs");
  });

  it("never sends a browser to another site", () => {
    for (const path of ["//evil.example/", "/\\evil.example/", "///x/"]) {
      // A full URL, so the path keeps its leading slashes as a server gets it.
      const res = proxy(
        new NextRequest(`https://statoss.test${path}`, {
          headers: { host: "statoss.test" },
        }),
      );
      expect(res.status).toBe(308);
      const location = new URL(res.headers.get("location") ?? "");
      expect(location.host).toBe("statoss.test");
      expect(location.pathname.startsWith("//")).toBe(false);
    }
  });

  it("answers the Sentry-compatible API where sentry-cli asks", () => {
    const res = proxy(req("/api/0/organizations/acme/chunk-upload/", "POST"));
    expect(res.status).not.toBe(308);
    expect(proxy(req("/")).status).not.toBe(308);
  });
});

describe("a server that was not told its address", () => {
  const asked = globalThis as { __statossPageDomain?: (h: string) => boolean };
  const names = [
    "APP_URL",
    "APP_HOST",
    "NEXT_PUBLIC_APP_URL",
    "BETTER_AUTH_URL",
  ];
  beforeEach(() => {
    for (const name of [...names, "ROOT_DOMAIN"]) vi.stubEnv(name, "");
    asked.__statossPageDomain = (h) => h === "status.acme.test";
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    delete asked.__statossPageDomain;
  });
  const rewrite = (path: string, host: string) =>
    proxy(req(path, "GET", host)).headers.get("x-middleware-rewrite");

  it("is the app on any host that is not a page's", () => {
    expect(proxy(req("/login", "GET", "homeserver:3000")).status).toBe(200);
    expect(rewrite("/login", "homeserver:3000")).toBeNull();
    expect(rewrite("/", "status.acme.test")).toContain(
      "/host/status.acme.test",
    );
    expect(proxy(req("/login", "GET", "status.acme.test")).status).toBe(404);
  });

  it("keeps the root domain's names for pages", () => {
    vi.stubEnv("ROOT_DOMAIN", "acme.test");
    expect(rewrite("/", "shop.acme.test")).toContain("/host/shop.acme.test");
  });

  it("serves the app on its own host alone once it was told", () => {
    vi.stubEnv("APP_URL", "https://statoss.test");
    expect(proxy(req("/login", "GET", "homeserver:3000")).status).toBe(404);
  });
});
