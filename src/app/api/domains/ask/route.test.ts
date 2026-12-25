import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { openDb } from "@/db";
import { statusPage, user } from "@/db/schema";

const { GET } = await import("./route");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

function ask(domain?: string, headers: Record<string, string> = {}) {
  const url = new URL("http://statoss.test/api/domains/ask");
  if (domain !== undefined) url.searchParams.set("domain", domain);
  return GET(new Request(url, { headers }));
}

beforeEach(() => {
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  handle.db
    .insert(user)
    .values({ id: "u1", name: "Owner", email: "owner@example.com" })
    .run();
  handle.db
    .insert(statusPage)
    .values({
      id: "p1",
      userId: "u1",
      name: "Example",
      slug: "example",
      customDomain: "status.example.com",
    })
    .run();
});

const saved = {
  app: process.env.APP_URL,
  host: process.env.APP_HOST,
  root: process.env.ROOT_DOMAIN,
};
afterEach(() => {
  for (const [key, value] of [
    ["APP_URL", saved.app],
    ["APP_HOST", saved.host],
    ["ROOT_DOMAIN", saved.root],
  ] as const)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

describe("the certificate ask endpoint", () => {
  it("needs a domain", async () => {
    expect((await ask()).status).toBe(400);
  });

  it("says no to a hostname that is on no page", async () => {
    expect((await ask("stranger.example.com")).status).toBe(404);
  });

  it("says yes to a page's saved domain, in any case", async () => {
    expect((await ask("status.example.com")).status).toBe(200);
    expect((await ask("Status.Example.com")).status).toBe(200);
  });

  it("says no once the domain is taken off", async () => {
    globals
      .__statossDb!.db.update(statusPage)
      .set({ customDomain: null })
      .where(eq(statusPage.id, "p1"))
      .run();
    expect((await ask("status.example.com")).status).toBe(404);
  });

  it("says yes to the app's own host", async () => {
    delete process.env.APP_HOST;
    process.env.APP_URL = "https://statoss.example.org";
    expect((await ask("statoss.example.org")).status).toBe(200);
    expect((await ask("other.example.org")).status).toBe(404);
  });

  it("says yes to <slug>.<ROOT_DOMAIN> only for a page that is served", async () => {
    process.env.ROOT_DOMAIN = "status.example.org";
    expect((await ask("example.status.example.org")).status).toBe(200);
    expect((await ask("missing.status.example.org")).status).toBe(404);
    expect((await ask("a.example.status.example.org")).status).toBe(404);
    globals
      .__statossDb!.db.update(statusPage)
      .set({ internal: true })
      .where(eq(statusPage.id, "p1"))
      .run();
    expect((await ask("example.status.example.org")).status).toBe(404);
  });

  it("answers nothing through the proxy", async () => {
    const res = await ask("status.example.com", { via: "1.1 Caddy" });
    expect(res.status).toBe(404);
  });
});
