import { afterEach, describe, expect, it } from "vitest";
import {
  domainProblem,
  hostOf,
  normalizeDomain,
  pageUrl,
  publicPageUrl,
  slugFromHost,
} from "./pages";
import { normalizeSlug, slugProblem } from "./slug";

describe("normalizeSlug", () => {
  it("lowercases and replaces anything that is not a hostname character", () => {
    expect(normalizeSlug("Acme Inc.")).toBe("acme-inc");
    expect(normalizeSlug("  --My_Site--  ")).toBe("my-site");
    expect(normalizeSlug("a".repeat(60))).toHaveLength(40);
  });
});

describe("slugProblem", () => {
  it("accepts a plain label", () => {
    expect(slugProblem("acme")).toBeNull();
    expect(slugProblem("acme-2")).toBeNull();
  });

  it("rejects short, malformed and reserved names", () => {
    expect(slugProblem("ab")).toMatch(/3 characters/);
    expect(slugProblem("-abc")).toMatch(/lowercase/);
    expect(slugProblem("app")).toMatch(/reserved/);
    expect(slugProblem("www")).toMatch(/reserved/);
  });
});

describe("hosts", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("strips the port from a Host header", () => {
    expect(hostOf("Example.com:3000")).toBe("example.com");
    expect(hostOf(null)).toBeNull();
  });

  it("finds the slug under the root domain only", () => {
    process.env.ROOT_DOMAIN = "example.net";
    expect(slugFromHost("acme.example.net")).toBe("acme");
    expect(slugFromHost("a.b.example.net")).toBeNull();
    expect(slugFromHost("status.acme.example")).toBeNull();
    delete process.env.ROOT_DOMAIN;
    expect(slugFromHost("acme.example.net")).toBeNull();
  });

  it("builds a subdomain address when there is a root domain, else a path", () => {
    process.env.APP_URL = "https://example.net";
    process.env.ROOT_DOMAIN = "example.net";
    expect(publicPageUrl("acme")).toBe("https://acme.example.net");
    delete process.env.ROOT_DOMAIN;
    expect(publicPageUrl("acme")).toBe("https://example.net/s/acme");
  });
});

describe("custom domains", () => {
  afterEach(() => {
    delete process.env.ROOT_DOMAIN;
    delete process.env.APP_URL;
  });

  it("normalizes what people paste", () => {
    expect(normalizeDomain(" https://Status.Example.com/ ")).toBe(
      "status.example.com",
    );
    expect(normalizeDomain("status.example.com.")).toBe("status.example.com");
  });

  it("rejects hostnames that are not custom", () => {
    process.env.ROOT_DOMAIN = "example.net";
    process.env.APP_URL = "https://example.net";
    expect(domainProblem("status.example.com")).toBeNull();
    expect(domainProblem("example.com")).toBeNull();
    expect(domainProblem("acme.example.net")).toMatch(/assigned/);
    expect(domainProblem("example.net")).toMatch(/own address|assigned/);
    expect(domainProblem("not a host")).toMatch(/hostname/);
    expect(domainProblem("localhost")).toMatch(/hostname/);
  });

  it("refuses the app's own name, whatever port the app is on", () => {
    process.env.APP_URL = "http://status.example.net:3000";
    expect(domainProblem("status.example.net")).toMatch(/own address/);
    expect(domainProblem("other.example.net")).toBeNull();
  });

  it("prefers the page's own domain for its address", () => {
    process.env.ROOT_DOMAIN = "example.net";
    process.env.APP_URL = "https://example.net";
    expect(pageUrl({ slug: "acme", customDomain: null })).toBe(
      "https://acme.example.net",
    );
    expect(pageUrl({ slug: "acme", customDomain: "status.acme.com" })).toBe(
      "https://status.acme.com",
    );
  });
});
