import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { invitation, member, session, user } from "@/db/schema";
import { snapshotDb } from "@/lib/test-db";

/*
 * Keeping teams apart, for the team actions. They hand the checks to
 * better-auth's organization plugin, so they run here with real sign-ins:
 * b, owner of team b, calls each with team a's ids and must change
 * nothing; b2 or d, with b's own, must get through. The rest of the
 * dashboard is covered in src/app/team-isolation.test.ts.
 */

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";
process.env.APP_URL = "http://localhost:3000";
// The people are made by signing up, so sign-up is open.
process.env.SIGNUP = "open";

const state = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
}));
vi.mock("@/lib/mail", async (original) => ({
  ...(await original<typeof import("@/lib/mail")>()),
  sendMail: () => Promise.resolve(),
}));

const globals = globalThis as {
  __statossDb?: ReturnType<typeof openDb>;
  __statossAuth?: unknown;
};
const password = "a password of some length";
const cookies = new Map<string, Headers>();

async function signUp(name: string): Promise<void> {
  const { auth } = await import("@/lib/auth");
  const email = `${name}@x.test`;
  await auth.api.signUpEmail({ body: { name, email, password } });
  globals
    .__statossDb!.db.update(user)
    .set({ emailVerified: true })
    .where(eq(user.email, email))
    .run();
  const res = await auth.api.signInEmail({
    body: { email, password },
    asResponse: true,
  });
  cookies.set(
    name,
    new Headers({
      cookie: res.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    }),
  );
}

function as(name: string) {
  state.headers = cookies.get(name)!;
}

function idOf(name: string): string {
  return globals
    .__statossDb!.db.select({ id: user.id })
    .from(user)
    .where(eq(user.email, `${name}@x.test`))
    .get()!.id;
}

function memberId(team: string, person: string): string {
  return globals
    .__statossDb!.db.select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, idOf(team)),
        eq(member.userId, idOf(person)),
      ),
    )
    .get()!.id;
}

function invitationFor(person: string): string {
  return globals
    .__statossDb!.db.select({ id: invitation.id })
    .from(invitation)
    .where(eq(invitation.email, `${person}@x.test`))
    .get()!.id;
}

/** Two teams, a and b, each with a member and an invitation waiting. */
beforeEach(async () => {
  globals.__statossDb = openDb(":memory:");
  // better-auth holds the database it was built with: built again.
  globals.__statossAuth = undefined;
  cookies.clear();
  const { auth } = await import("@/lib/auth");
  for (const name of ["a", "a2", "b", "b2", "c", "d"]) await signUp(name);
  for (const [owner, joiner, waiting] of [
    ["a", "a2", "c"],
    ["b", "b2", "d"],
  ]) {
    const team = idOf(owner);
    const invite = await auth.api.createInvitation({
      headers: cookies.get(owner)!,
      body: {
        email: `${joiner}@x.test`,
        role: "member",
        organizationId: team,
      },
    });
    await auth.api.acceptInvitation({
      headers: cookies.get(joiner)!,
      body: { invitationId: invite.id },
    });
    await auth.api.createInvitation({
      headers: cookies.get(owner)!,
      body: {
        email: `${waiting}@x.test`,
        role: "member",
        organizationId: team,
      },
    });
  }
});

/** A session's use refreshes it; that is not a change to anyone's team. */
const snapshot = () =>
  snapshotDb(globals.__statossDb!.sqlite, {
    session: ["updated_at", "expires_at"],
  });

async function attempt(call: () => Promise<unknown>): Promise<boolean> {
  const before = snapshot();
  try {
    await call();
  } catch {
    // Redirects end most of these; the database says what happened.
  }
  return snapshot() !== before;
}

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
}

const team = await import("./actions");
const invite = await import("@/app/(auth)/invite/[id]/actions");

interface Case {
  name: string;
  /** Who calls, with team a's ids, and who calls with team b's. */
  refused: [string, () => Promise<unknown>];
  own: [string, () => Promise<unknown>];
}

const CASES: Case[] = [
  {
    name: "cancelInvite",
    refused: [
      "b",
      () => team.cancelInvite(form({ invitationId: invitationFor("c") })),
    ],
    own: [
      "b",
      () => team.cancelInvite(form({ invitationId: invitationFor("d") })),
    ],
  },
  {
    name: "removeMember",
    refused: [
      "b",
      () => team.removeMember(form({ memberId: memberId("a", "a2") })),
    ],
    own: [
      "b",
      () => team.removeMember(form({ memberId: memberId("b", "b2") })),
    ],
  },
  {
    name: "changeRole",
    refused: [
      "b",
      () =>
        team.changeRole(form({ memberId: memberId("a", "a2"), role: "admin" })),
    ],
    own: [
      "b",
      () =>
        team.changeRole(form({ memberId: memberId("b", "b2"), role: "admin" })),
    ],
  },
  {
    name: "leaveTeam",
    refused: ["b", () => team.leaveTeam(form({ teamId: idOf("a") }))],
    own: ["b2", () => team.leaveTeam(form({ teamId: idOf("b") }))],
  },
  {
    name: "switchTeam",
    refused: ["b", () => team.switchTeam(form({ teamId: idOf("a") }))],
    // Joining b made it b2's active team; back to b2's own.
    own: ["b2", () => team.switchTeam(form({ teamId: idOf("b2") }))],
  },
  {
    name: "acceptInvite",
    refused: [
      "b",
      () => invite.acceptInvite(form({ invitationId: invitationFor("c") })),
    ],
    own: [
      "d",
      () => invite.acceptInvite(form({ invitationId: invitationFor("d") })),
    ],
  },
  {
    name: "declineInvite",
    refused: [
      "b",
      () => invite.declineInvite(form({ invitationId: invitationFor("c") })),
    ],
    own: [
      "d",
      () => invite.declineInvite(form({ invitationId: invitationFor("d") })),
    ],
  },
];

/** Actions that name nothing of another team's. */
const EXCUSED: Record<string, string> = {
  inviteMember: "invites to the session's own team",
  renameTeam: "renames the session's own team",
  setTwoFactorRequired: "sets the session's own team",
  saveTeam: "renames and sets the session's own team",
};

describe("keeping teams apart: team actions", () => {
  it("covers every team action", () => {
    const exported = [team, invite].flatMap((mod) =>
      Object.entries(mod)
        .filter(([, v]) => typeof v === "function")
        .map(([k]) => k),
    );
    const listed = new Set([
      ...CASES.map((c) => c.name),
      ...Object.keys(EXCUSED),
    ]);
    expect(exported.filter((name) => !listed.has(name))).toEqual([]);
  });

  it.each(CASES)("$name refuses another team's ids", async (c) => {
    as(c.refused[0]);
    expect(await attempt(c.refused[1])).toBe(false);
    as(c.own[0]);
    expect(await attempt(c.own[1])).toBe(true);
  });

  it("lets only an owner or admin with two-factor require it", async () => {
    const { organization } = await import("@/db/schema");
    const required = () =>
      globals
        .__statossDb!.db.select({ on: organization.requireTwoFactor })
        .from(organization)
        .where(eq(organization.id, idOf("b")))
        .get()?.on;
    const on = form({ required: "on" });
    as("b2");
    await team.switchTeam(form({ teamId: idOf("b") })).catch(() => undefined);
    expect(await team.setTwoFactorRequired({}, on)).toHaveProperty("error");
    as("b");
    expect(await team.setTwoFactorRequired({}, on)).toMatchObject({
      error: expect.stringMatching(/yourself first/),
    });
    globals
      .__statossDb!.db.update(user)
      .set({ twoFactorEnabled: true })
      .where(eq(user.id, idOf("b")))
      .run();
    expect(await team.setTwoFactorRequired({}, on)).toMatchObject({
      ok: true,
    });
    expect(required()).toBe(true);
  });

  it("logs each change in the team's own audit log", async () => {
    const { auditEvents, describeAudit } = await import("@/lib/audit");
    const log = (name: string) =>
      auditEvents(globals.__statossDb!.db, idOf(name))
        .filter((r) => r.action !== "signed-in")
        .reverse()
        .map((r) => `${r.actor}: ${describeAudit(r)}`);
    as("b");
    await team.changeRole(
      form({ memberId: memberId("b", "b2"), role: "admin" }),
    );
    await team.cancelInvite(form({ invitationId: invitationFor("d") }));
    // What b2 made as an admin goes with them.
    const { auth } = await import("@/lib/auth");
    await auth.api.createInvitation({
      headers: cookies.get("b2")!,
      body: { email: "e@x.test", role: "member", organizationId: idOf("b") },
    });
    const { createApiKey } = await import("@/lib/api-keys");
    const made = createApiKey(
      globals.__statossDb!.db,
      {
        userId: idOf("b"),
        name: "CI",
        access: "write",
        pageId: null,
        createdBy: idOf("b2"),
      },
      Date.now(),
    );
    if ("error" in made) throw new Error(made.error);
    await team.removeMember(form({ memberId: memberId("b", "b2") }));
    await team.renameTeam({}, form({ name: "Bee" }));
    expect(log("b")).toEqual([
      "b@x.test: Changed the role of b2@x.test (member to admin)",
      "b@x.test: Cancelled the invitation to d@x.test",
      "b@x.test: Removed b2@x.test",
      "b@x.test: Cancelled the invitation to e@x.test (sent by b2@x.test)",
      `b@x.test: Revoked the API key CI (${made.row.prefix}...) (made by b2@x.test)`,
      "b@x.test: Renamed the team Bee",
    ]);
    expect(log("a")).toEqual([]);
  });

  it("keeps b working in its own team after asking for a's", async () => {
    as("b");
    await attempt(() => team.switchTeam(form({ teamId: idOf("a") })));
    const rows = globals
      .__statossDb!.db.select({ active: session.activeOrganizationId })
      .from(session)
      .where(eq(session.userId, idOf("b")))
      .all();
    expect(rows.every((r) => r.active !== idOf("a"))).toBe(true);
  });
});
