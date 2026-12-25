import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { statusPage } from "@/db/schema";
import {
  domainView,
  removeCustomDomain,
  removedDomainDetail,
  saveCustomDomain,
} from "./page-domain";
import { customDomainServed, pageUrl } from "./pages";
import { testDb } from "./test-db";

const globals = globalThis as { __statossDb?: ReturnType<typeof testDb> };
let db: ReturnType<typeof testDb>["db"];

const page = (id = "p1") =>
  db.select().from(statusPage).where(eq(statusPage.id, id)).get()!;

beforeEach(() => {
  vi.stubEnv("APP_URL", "https://app.example.net");
  vi.stubEnv("ROOT_DOMAIN", "example.net");
  globals.__statossDb = testDb();
  db = globals.__statossDb.db;
  db.insert(statusPage)
    .values({ id: "p2", userId: "u1", name: "Docs", slug: "docs-site" })
    .run();
});
afterEach(() => vi.unstubAllEnvs());

describe("a page's own domain", () => {
  it("is live as soon as it is saved", () => {
    expect(domainView(page())).toEqual({ domain: null, live: false });
    expect(pageUrl(page())).toBe("https://example.example.net");
    expect(saveCustomDomain(page(), "https://Status.Acme.test/")).toEqual({
      domain: "status.acme.test",
      detail: "domain status.acme.test",
    });
    expect(domainView(page())).toEqual({
      domain: "status.acme.test",
      live: true,
    });
    expect(customDomainServed(page())).toBe(true);
    expect(pageUrl(page())).toBe("https://status.acme.test");
  });

  it("says what it was when it changes", () => {
    saveCustomDomain(page(), "status.acme.test");
    expect(saveCustomDomain(page(), "status.acme.test")).toMatchObject({
      detail: "domain status.acme.test",
    });
    expect(saveCustomDomain(page(), "up.acme.test")).toEqual({
      domain: "up.acme.test",
      detail: "domain status.acme.test to up.acme.test",
    });
    expect(removedDomainDetail(page())).toBe("domain up.acme.test removed");
  });

  it("refuses an empty field, no hostname, the server's own and one in use", () => {
    saveCustomDomain(page("p2"), "status.acme.test");
    for (const [input, code] of [
      ["", "bad_request"],
      ["not a host", "bad_request"],
      ["app.example.net", "bad_request"],
      ["shop.example.net", "bad_request"],
      ["STATUS.acme.test", "conflict"],
    ])
      expect(saveCustomDomain(page(), input), input).toMatchObject({ code });
    expect(page().customDomain).toBeNull();
  });

  it("is free for another page once taken off", () => {
    saveCustomDomain(page(), "status.acme.test");
    removeCustomDomain("p1");
    expect(domainView(page())).toEqual({ domain: null, live: false });
    expect(removedDomainDetail(page())).toBe("domain removed");
    expect(saveCustomDomain(page("p2"), "status.acme.test")).toMatchObject({
      domain: "status.acme.test",
    });
  });
});
