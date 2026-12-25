import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { alertDestination, auditEvent, user } from "@/db/schema";
import { ensureOwnTeam } from "@/lib/teams";
import { snapshotDb } from "@/lib/test-db";

/*
 * The account's list with the destinations that carry a token: Telegram's
 * bot token and Pushover's application token are sealed in the file, kept
 * when the change form leaves them blank, and never written to the audit
 * log or said back in a test's answer.
 */

vi.mock("@/lib/session", () => {
  const session = {
    user: { id: "u1", email: "owner@example.com", name: "Owner" },
    session: { activeOrganizationId: "u1" },
  };
  const team = {
    id: "u1",
    name: "Owner",
    role: "owner",
    ownerEmail: "owner@example.com",
  };
  return {
    requireSession: () => Promise.resolve(session),
    requireTeam: () => Promise.resolve({ session, team }),
  };
});
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const {
  addAccountDestination,
  testAccountDestination,
  updateAccountDestination,
} = await import("./actions");

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const BOT = "110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
const NEW_BOT = "110201543:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
const APP = "azGDORePK8gMaC0QOYAMyEEuzJnyUi";
const USER = "uQiRzpo4DXghDmr9QzzfQu27cmVRsG";

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
}

function rows() {
  return globals.__statossDb!.db.select().from(alertDestination).all();
}

beforeEach(() => {
  // Telegram is played by a stubbed fetch, at an address with no lookup.
  vi.stubEnv("TELEGRAM_API_URL", "http://127.0.0.1:9");
  vi.stubEnv("ALLOW_PRIVATE_TARGETS", "1");
  const handle = openDb(":memory:");
  globals.__statossDb = handle;
  handle.db
    .insert(user)
    .values({ id: "u1", name: "Owner", email: "owner@example.com" })
    .run();
  ensureOwnTeam(handle.db, { id: "u1", name: "Owner" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("a destination with a token", () => {
  it("is sealed, logged by its chat or key, and its token kept through a blank change", async () => {
    expect(
      await addAccountDestination(
        {},
        form({ kind: "telegram", secret: BOT, target: "-1001234567890" }),
      ),
    ).toEqual({ ok: true, message: "Added." });
    expect(
      await addAccountDestination(
        {},
        form({ kind: "pushover", secret: APP, target: USER, emergency: "on" }),
      ),
    ).toEqual({ ok: true, message: "Added." });
    const [telegram, pushover] = rows();
    expect(pushover.emergency).toBe(true);

    // The change form leaves the token blank: the chat moves, the token stays.
    expect(
      await updateAccountDestination(
        {},
        form({ destinationId: telegram.id, target: "-42", secret: "" }),
      ),
    ).toEqual({ ok: true });
    // Unticked, the switch goes off; a new token replaces the saved one.
    expect(
      await updateAccountDestination(
        {},
        form({ destinationId: pushover.id, target: USER, secret: "" }),
      ),
    ).toEqual({ ok: true });
    expect(
      rows().map((d) => [d.kind, d.target, d.secret, d.emergency]),
    ).toEqual([
      ["telegram", "-42", BOT, false],
      ["pushover", USER, APP, false],
    ]);
    await updateAccountDestination(
      {},
      form({ destinationId: telegram.id, target: "-42", secret: NEW_BOT }),
    );
    expect(rows()[0].secret).toBe(NEW_BOT);
    expect(
      await updateAccountDestination(
        {},
        form({ destinationId: telegram.id, target: "-42", secret: "nope" }),
      ),
    ).toEqual({
      error:
        "That is not a bot token. One looks like 110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw.",
    });

    const db = globals.__statossDb!;
    const audit = db.db.select().from(auditEvent).all();
    expect(audit.map((e) => [e.action, e.targetLabel])).toEqual([
      ["destination.added", "chat -1001234567890"],
      ["destination.added", `user key ending ${USER.slice(-4)}`],
      ["destination.changed", "chat -42"],
      ["destination.changed", `user key ending ${USER.slice(-4)}`],
      ["destination.changed", "chat -42"],
    ]);
    const file = snapshotDb(db.sqlite);
    for (const token of [BOT, NEW_BOT, APP]) expect(file).not.toContain(token);
  });

  it("tests through the bot and says what Telegram answered, without the token", async () => {
    await addAccountDestination(
      {},
      form({ kind: "telegram", secret: BOT, target: "-1001234567890" }),
    );
    const sent: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        sent.push(`${String(url)} ${String(init?.body)}`);
        return Response.json(
          {
            ok: false,
            error_code: 400,
            description: "Bad Request: chat not found",
          },
          { status: 400 },
        );
      }),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await testAccountDestination(
      {},
      form({ destinationId: rows()[0].id }),
    );
    errorSpy.mockRestore();
    expect(result).toEqual({ error: "Telegram says the chat was not found." });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`http://127.0.0.1:9/bot${BOT}/sendMessage`);
    expect(JSON.parse(sent[0].split(" ").slice(1).join(" "))).toMatchObject({
      chat_id: "-1001234567890",
      text: expect.stringContaining("<b>StatOSS: test alert</b>"),
    });
  });
});
