import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  contactMethod,
  member,
  schedule,
  scheduleOverride,
  user,
} from "@/db/schema";
import { ensureOwnTeam } from "@/lib/teams";

/*
 * On-call's actions for someone who is a plain member of team a: they
 * cover shifts themselves, and only owners and admins change schedules or
 * put someone else on call.
 */

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

vi.mock("@/lib/session", async () => {
  const { getDrizzle } = await import("@/db");
  const { activeTeam } = await import("@/lib/teams");
  const person = { id: "m", name: "Mo", email: "m@x.test" };
  const session = () => ({
    user: person,
    session: { activeOrganizationId: "a" },
  });
  return {
    requireSession: async () => session(),
    requireTeam: async () => ({
      session: session(),
      team: activeTeam(getDrizzle(), person, "a"),
    }),
  };
});
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
}));

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const NOW = Date.now();
const HOUR = 3_600_000;

function db() {
  return globals.__statossDb!.db;
}

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.append(k, v);
  return data;
}

/** "2026-10-05T09:00" h hours from now, on a UTC schedule's clock. */
const wall = (h: number) => new Date(NOW + h * HOUR).toISOString().slice(0, 16);

beforeEach(() => {
  globals.__statossDb = openDb(":memory:");
  for (const [id, email] of [
    ["a", "a@x.test"],
    ["m", "m@x.test"],
  ])
    db()
      .insert(user)
      .values({ id, name: id, email, emailVerified: true })
      .run();
  ensureOwnTeam(db(), { id: "a", name: "a" });
  ensureOwnTeam(db(), { id: "m", name: "m" });
  db()
    .insert(member)
    .values({
      id: "mm",
      organizationId: "a",
      userId: "m",
      role: "member",
      createdAt: new Date(NOW),
    })
    .run();
  db()
    .insert(schedule)
    .values({
      id: "sc",
      teamId: "a",
      name: "Primary",
      timeZone: "UTC",
      createdAt: NOW,
    })
    .run();
  for (const userId of ["a", "m"])
    db()
      .insert(scheduleOverride)
      .values({
        id: `ov-${userId}`,
        scheduleId: "sc",
        userId,
        startsAt: NOW,
        endsAt: NOW + HOUR,
        createdAt: NOW,
      })
      .run();
});

const actions = await import("./actions");
const none = {} as never;

describe("a member", () => {
  it("covers a shift themselves, and nobody else", async () => {
    expect(
      await actions.newOverride(
        none,
        form({ scheduleId: "sc", userId: "a", start: wall(1), end: wall(2) }),
      ),
    ).toEqual({
      error: "Only owners and admins can change someone else's cover.",
    });
    expect(
      await actions.newOverride(
        none,
        form({ scheduleId: "sc", userId: "m", start: wall(1), end: wall(2) }),
      ),
    ).toMatchObject({ ok: true });
  });

  it("removes their own override, not someone else's", async () => {
    expect(
      await actions.deleteOverride(
        none,
        form({ scheduleId: "sc", overrideId: "ov-a" }),
      ),
    ).toMatchObject({ error: expect.any(String) });
    expect(
      await actions.deleteOverride(
        none,
        form({ scheduleId: "sc", overrideId: "ov-m" }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      db()
        .select()
        .from(scheduleOverride)
        .all()
        .map((o) => o.id),
    ).toEqual(["ov-a"]);
  });

  it("does not change the schedule itself", async () => {
    expect(
      await actions.saveSchedule(
        none,
        form({ scheduleId: "sc", name: "Renamed", timeZone: "UTC" }),
      ),
    ).toEqual({
      error:
        "Only the team's owner and admins can change schedules and escalation.",
    });
  });

  it("removes their own ways even with on-call off", async () => {
    vi.stubEnv("MAX_ALERT_SOURCES", "0");
    db()
      .insert(contactMethod)
      .values({
        id: "cm",
        userId: "m",
        kind: "ntfy",
        target: "https://ntfy.sh/mo",
        createdAt: NOW,
      })
      .run();
    expect(
      await actions.removeWay(none, form({ methodId: "cm" })),
    ).toMatchObject({ ok: true });
    expect(
      db().select().from(contactMethod).where(eq(contactMethod.id, "cm")).get(),
    ).toBeUndefined();
  });
});
