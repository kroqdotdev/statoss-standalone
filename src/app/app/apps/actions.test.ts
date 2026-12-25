import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appKey, auditEvent, type App } from "@/db/schema";
import { appKeys, createApp } from "@/lib/apps";
import { ensureOwnTeam } from "@/lib/teams";
import { testDb } from "@/lib/test-db";

/*
 * The key actions of an app's page: what saving a key's protection answers
 * (the list as kept, for the box to show) and what the audit log says of a
 * key that was added or changed.
 */

const state = vi.hoisted(() => ({
  role: "owner" as "owner" | "admin" | "member",
}));

vi.mock("@/lib/session", () => ({
  requireTeam: () =>
    Promise.resolve({
      session: {
        user: { id: "u1", email: "owner@example.com", name: "Owner" },
      },
      team: { id: "u1", name: "Team", role: state.role },
    }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

const { newKey, saveKeyProtection } = await import("./actions");

const globals = globalThis as { __statossDb?: unknown };
let db: ReturnType<typeof testDb>["db"];
let web: App;

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

const liveKey = () => appKeys(db, web.id)[0];
const audits = (action: string) =>
  db.select().from(auditEvent).where(eq(auditEvent.action, action)).all();

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  const made = createApp(db, "u1", { name: "Web", pageId: "p1" }, 1);
  if ("error" in made) throw new Error(made.error);
  web = made.app;
  state.role = "owner";
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("saveKeyProtection", () => {
  it("answers with the websites as they are kept: cleaned, in lower case, once each", async () => {
    const res = await saveKeyProtection(
      {},
      form({
        appId: web.id,
        key: liveKey().key,
        websites: "Example.com\nhttps://*.Example.com/app\n  example.com  ",
        ratePerMinute: "300",
      }),
    );
    expect(res).toEqual({
      ok: true,
      message: "Saved.",
      websites: ["example.com", "*.example.com"],
    });
    expect(liveKey()).toMatchObject({
      allowedOrigins: ["example.com", "*.example.com"],
      ratePerMinute: 300,
    });
  });

  it("answers with an empty list when the box was emptied", async () => {
    await saveKeyProtection(
      {},
      form({
        appId: web.id,
        key: liveKey().key,
        websites: "example.com",
        ratePerMinute: "300",
      }),
    );
    const res = await saveKeyProtection(
      {},
      form({
        appId: web.id,
        key: liveKey().key,
        websites: "",
        ratePerMinute: "300",
      }),
    );
    expect(res).toEqual({ ok: true, message: "Saved.", websites: [] });
  });

  it("refuses a wildcard for a public suffix, and keeps what the key had", async () => {
    const res = await saveKeyProtection(
      {},
      form({
        appId: web.id,
        key: liveKey().key,
        websites: "*.co.uk",
        ratePerMinute: "300",
      }),
    );
    expect(res).toEqual({
      error:
        "*.co.uk would allow every site under co.uk. Use a name like example.co.uk.",
    });
    expect(liveKey().allowedOrigins).toEqual([]);
  });

  it("records the websites and the rate in the audit log", async () => {
    await saveKeyProtection(
      {},
      form({
        appId: web.id,
        key: liveKey().key,
        websites: "example.com",
        ratePerMinute: "300",
      }),
    );
    expect(audits("app.key-protection").map((e) => e.detail)).toEqual([
      "Default: example.com, 300 a minute",
    ]);
  });
});

describe("newKey", () => {
  it("records the websites and the rate the key was given in the audit log", async () => {
    expect(await newKey({}, form({ appId: web.id, label: "Deploys" }))).toEqual(
      { ok: true, message: "Key added." },
    );
    expect(appKeys(db, web.id)).toHaveLength(2);
    expect(audits("app.key").map((e) => e.detail)).toEqual([
      "Deploys: any website, 1200 a minute",
    ]);
    // The key row is what the entry describes.
    const row = db
      .select()
      .from(appKey)
      .where(eq(appKey.label, "Deploys"))
      .get();
    expect(row).toMatchObject({ allowedOrigins: [], ratePerMinute: 1200 });
  });
});
