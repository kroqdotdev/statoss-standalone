import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { openDb } from "@/db";
import { auditEvent, serverSetting, user } from "@/db/schema";
import { resolveSetting, setting } from "@/lib/settings";
import { ensureOwnTeam } from "@/lib/teams";

/*
 * The Server screen's actions: only the admin saves, a value is checked
 * as the setting reads it, the held value changes at once, a value the
 * environment decides is refused, and every change is in the audit log.
 */

const who = vi.hoisted(() => ({ email: "admin@example.com" }));

vi.mock("@/lib/session", () => {
  const team = { id: "u1", name: "Admin", role: "owner" };
  return {
    requireTeam: () =>
      Promise.resolve({
        session: {
          user: { id: "u1", email: who.email, name: "Admin" },
          session: { activeOrganizationId: "u1" },
        },
        team,
      }),
  };
});
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const { resetServerSetting, saveServerSetting } = await import("./actions");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
}

beforeEach(() => {
  vi.stubEnv("ADMIN_EMAILS", "admin@example.com");
  vi.stubEnv("CONFIG_PATH", "/nonexistent/config.yaml");
  vi.stubEnv("CHECK_TIMEOUT_SECONDS", "");
  who.email = "admin@example.com";
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  handle.db
    .insert(user)
    .values({
      id: "u1",
      name: "Admin",
      email: "admin@example.com",
      emailVerified: true,
    })
    .run();
  ensureOwnTeam(handle.db, { id: "u1", name: "Admin" });
});

afterEach(() => {
  globals.__statossDb?.sqlite.close();
  globals.__statossDb = undefined;
  vi.unstubAllEnvs();
});

describe("saveServerSetting", () => {
  it("saves a value, holds it at once and logs the change", async () => {
    expect(
      await saveServerSetting({}, form({ key: "downAfter", value: "4" })),
    ).toEqual({ ok: true, message: "Saved." });
    expect(setting("downAfter")).toBe(4);
    expect(resolveSetting("downAfter").origin).toBe("dashboard");
    const db = globals.__statossDb!.db;
    expect(
      db
        .select({ value: serverSetting.value, by: serverSetting.updatedBy })
        .from(serverSetting)
        .where(eq(serverSetting.key, "downAfter"))
        .get(),
    ).toEqual({ value: "4", by: "u1" });
    const logged = db.select().from(auditEvent).all();
    expect(logged.map((e) => [e.action, e.detail])).toEqual([
      ["server.changed", "2 to 4"],
    ]);
  });

  it("refuses a value the setting does not take", async () => {
    const answer = await saveServerSetting(
      {},
      form({ key: "downAfter", value: "0" }),
    );
    expect(answer.error).toMatch(/whole number from 1 to 20/);
    expect(setting("downAfter")).toBe(2);
  });

  it("takes a switch left unticked as off, and a list one per line", async () => {
    await saveServerSetting({}, form({ key: "poweredBy" }));
    expect(setting("poweredBy")).toBe(false);
    await saveServerSetting(
      {},
      form({
        key: "canaryUrls",
        value: "https://a.example\n\nhttps://b.example",
      }),
    );
    expect(setting("canaryUrls")).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
  });

  it("refuses anyone but the admin", async () => {
    who.email = "someone@example.com";
    const answer = await saveServerSetting(
      {},
      form({ key: "downAfter", value: "4" }),
    );
    expect(answer.error).toMatch(/admin/);
    expect(setting("downAfter")).toBe(2);
  });

  it("refuses a setting the environment decides, and an unknown one", async () => {
    vi.stubEnv("CHECK_TIMEOUT_SECONDS", "5");
    const answer = await saveServerSetting(
      {},
      form({ key: "checkTimeoutSeconds", value: "8" }),
    );
    expect(answer.error).toMatch(/CHECK_TIMEOUT_SECONDS/);
    expect(setting("checkTimeoutSeconds")).toBe(5);
    expect(
      (await saveServerSetting({}, form({ key: "nope", value: "1" }))).error,
    ).toBeDefined();
  });
});

describe("resetServerSetting", () => {
  it("forgets the dashboard's value, so the default counts again", async () => {
    await saveServerSetting({}, form({ key: "downAfter", value: "4" }));
    expect(
      await resetServerSetting({}, form({ key: "downAfter" })),
    ).toMatchObject({ ok: true });
    expect(resolveSetting("downAfter")).toEqual({
      value: 2,
      origin: "default",
    });
    const logged = globals.__statossDb!.db.select().from(auditEvent).all();
    expect(logged.at(-1)?.detail).toBe("4 to the default, 2");
  });
});
