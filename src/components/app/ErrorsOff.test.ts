import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { user } from "@/db/schema";
import { MailOff } from "./MailOff";

const who = vi.hoisted(() => ({ email: "admin@example.com" }));
vi.mock("@/lib/session", () => ({
  getSession: () => Promise.resolve({ user: { email: who.email } }),
}));

const { ErrorsOff, errorsOff } = await import("./ErrorsOff");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

afterEach(() => {
  globals.__statossDb?.sqlite.close();
  globals.__statossDb = undefined;
  vi.unstubAllEnvs();
});

describe("ErrorsOff", () => {
  it("goes by CLICKHOUSE_URL", () => {
    vi.stubEnv("CLICKHOUSE_URL", "");
    expect(errorsOff()).toBe(true);
    vi.stubEnv("CLICKHOUSE_URL", "http://clickhouse:8123");
    expect(errorsOff()).toBe(false);
  });

  it("gives the admin the steps and the docs, and tells anyone else to ask", async () => {
    vi.stubEnv("ADMIN_EMAILS", "admin@example.com");
    const handle = openDb(":memory:");
    globals.__statossDb = handle;
    const email = "admin@example.com";
    handle.db
      .insert(user)
      .values({ id: "u1", name: "Admin", email, emailVerified: true })
      .run();
    who.email = "admin@example.com";
    const admin = renderToStaticMarkup(await ErrorsOff({}));
    expect(admin).toContain("Errors and logs are off on this server");
    expect(admin).toContain("CLICKHOUSE_URL");
    expect(admin).toContain('href="/docs/clickhouse"');
    who.email = "member@example.com";
    const member = renderToStaticMarkup(await ErrorsOff({}));
    expect(member).toContain("Errors and logs are off on this server");
    expect(member).toContain("Ask the person who runs it");
    expect(member).not.toContain("/docs/clickhouse");
  });
});

describe("MailOff", () => {
  it("points the admin at Server and anyone else at the admin", () => {
    expect(renderToStaticMarkup(MailOff({ admin: true }))).toContain(
      'href="/app/server"',
    );
    const member = renderToStaticMarkup(MailOff({ admin: false }));
    expect(member).toContain("Mail is off on this server");
    expect(member).not.toContain("/app/server");
  });
});
