import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apiKey,
  app,
  issue,
  invitation,
  member,
  organization,
  pageAlertMember,
  user,
} from "@/db/schema";
import {
  activeTeam,
  deleteOwnTeam,
  ensureOwnTeam,
  forgetMember,
  hasTwoFactor,
  invitationById,
  otherMemberships,
  pendingInvites,
  teamMembers,
  seatsUsed,
  teamOf,
  teamsOf,
} from "./teams";
import { testDb } from "./test-db";

const ann = { id: "u1", name: "Owner", email: "owner@example.com" };

afterEach(() => {
  vi.unstubAllEnvs();
});

const globals = globalThis as { __statossDb?: ReturnType<typeof testDb> };

/** u1's team, with Bo (u2) in it as an admin; Bo owns a team of his own. */
function withBo() {
  const handle = testDb();
  globals.__statossDb = handle;
  const { db } = handle;
  ensureOwnTeam(db, ann);
  db.insert(user).values({ id: "u2", name: "Bo", email: "bo@x.test" }).run();
  ensureOwnTeam(db, { id: "u2", name: "Bo" });
  db.insert(member)
    .values({
      id: "m-bo",
      organizationId: "u1",
      userId: "u2",
      role: "admin",
      createdAt: new Date(1000),
    })
    .run();
  return db;
}

describe("teams", () => {
  it("makes an account's own team once, owned by the account", () => {
    const { db } = testDb();
    ensureOwnTeam(db, ann);
    ensureOwnTeam(db, ann);
    expect(db.select().from(organization).all()).toMatchObject([
      { id: "u1", name: "Owner", slug: "u1" },
    ]);
    expect(db.select().from(member).all()).toMatchObject([
      { organizationId: "u1", userId: "u1", role: "owner" },
    ]);
  });

  it("works in a team the person is on, and never in one they are not", () => {
    const db = withBo();
    const bo = { id: "u2", name: "Bo", email: "bo@x.test" };
    expect(activeTeam(db, bo, "u1")).toEqual({
      id: "u1",
      name: "Owner",
      role: "admin",
      ownerEmail: "owner@example.com",
    });
    expect(teamsOf(db, "u2")).toEqual([
      { id: "u2", name: "Bo", role: "owner" },
      { id: "u1", name: "Owner", role: "admin" },
    ]);
    // A team the person is not in is never the active one.
    expect(activeTeam(db, ann, "u2").id).toBe("u1");
  });

  it("lists the owner first, and counts the people", () => {
    const db = withBo();
    for (const id of ["c", "d", "e"]) {
      db.insert(user)
        .values({ id, name: id, email: `${id}@x.test` })
        .run();
      db.insert(member)
        .values({
          id: `m-${id}`,
          organizationId: "u1",
          userId: id,
          role: "member",
          createdAt: new Date(2000),
        })
        .run();
    }
    expect(teamMembers(db, "u1").map((m) => [m.userId, m.role])).toEqual([
      ["u1", "owner"],
      ["u2", "admin"],
      ["c", "member"],
      ["d", "member"],
      ["e", "member"],
    ]);
    expect(seatsUsed(db, "u1")).toBe(5);
    expect(seatsUsed(db, "u2")).toBe(1);
  });

  it("shows an invitation while it is open", () => {
    const db = withBo();
    db.insert(invitation)
      .values({
        id: "inv-1",
        organizationId: "u1",
        email: "new@x.test",
        role: "member",
        status: "pending",
        expiresAt: new Date(10_000),
        inviterId: "u1",
      })
      .run();
    expect(invitationById(db, "inv-1", 5_000)).toMatchObject({
      email: "new@x.test",
      teamName: "Owner",
      inviter: "Owner",
      open: true,
    });
    expect(pendingInvites(db, "u1", 5_000).map((i) => i.id)).toEqual(["inv-1"]);
    expect(invitationById(db, "inv-1", 20_000)?.open).toBe(false);
    expect(pendingInvites(db, "u1", 20_000)).toEqual([]);
  });

  it("takes a leaver's alert boxes, API keys and invitations on the team, and leaves the rest", () => {
    const db = withBo();
    const invite = (id: string, by: string) =>
      db
        .insert(invitation)
        .values({
          id,
          organizationId: "u1",
          email: `${id}@x.test`,
          role: "admin",
          status: "pending",
          expiresAt: new Date(Date.now() + 60_000),
          inviterId: by,
        })
        .run();
    invite("from-bo", "u2");
    invite("from-ann", "u1");
    db.insert(pageAlertMember).values({ pageId: "p1", userId: "u2" }).run();
    const key = (id: string, team: string, by: string | null) =>
      db
        .insert(apiKey)
        .values({
          id,
          userId: team,
          name: id,
          keyHash: id,
          prefix: id,
          access: "read",
          createdBy: by,
        })
        .run();
    key("bo-in-ann", "u1", "u2");
    key("ann-own", "u1", "u1");
    key("bo-own", "u2", "u2");
    // An issue in Ann's team assigned to Bo, and one in Bo's own team.
    for (const [appId, team, num] of [
      ["ann-app", "u1", 1],
      ["bo-app", "u2", 2],
    ] as const) {
      db.insert(app)
        .values({
          id: appId,
          teamId: team,
          num,
          name: appId,
          slug: appId,
          createdAt: 0,
        })
        .run();
      db.insert(issue)
        .values({
          id: `${appId}-issue`,
          appId,
          num: 1,
          title: "Boom",
          assigneeId: "u2",
          firstSeen: 0,
          lastSeen: 0,
          createdAt: 0,
        })
        .run();
    }
    forgetMember(db, "u1", "u2");
    expect(
      db
        .select({ id: issue.id, to: issue.assigneeId })
        .from(issue)
        .all()
        .sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual([
      { id: "ann-app-issue", to: null },
      { id: "bo-app-issue", to: "u2" },
    ]);
    expect(db.select().from(pageAlertMember).all()).toEqual([]);
    expect(
      db
        .select({ id: apiKey.id })
        .from(apiKey)
        .all()
        .map((k) => k.id)
        .sort(),
    ).toEqual(["ann-own", "bo-own"]);
    expect(
      db
        .select({ id: invitation.id, status: invitation.status })
        .from(invitation)
        .all(),
    ).toEqual([
      { id: "from-bo", status: "canceled" },
      { id: "from-ann", status: "pending" },
    ]);
  });

  it("lists the other teams a person is in", () => {
    const db = withBo();
    expect(otherMemberships(db, "u2")).toEqual([
      { id: "u1", name: "Owner", needsTwoFactor: false },
    ]);
    expect(otherMemberships(db, "u1")).toEqual([]);
  });

  it("keeps people without two-factor sign-in out of a team that requires it", () => {
    const db = withBo();
    const bo = { id: "u2", name: "Bo", email: "bo@x.test" };
    db.update(organization)
      .set({ requireTwoFactor: true })
      .where(eq(organization.id, "u1"))
      .run();
    expect(activeTeam(db, bo, "u1").id).toBe("u2");
    expect(teamsOf(db, "u2").map((t) => t.id)).toEqual(["u2"]);
    expect(otherMemberships(db, "u2")[0].needsTwoFactor).toBe(true);
    // The owner is never kept out of their own team.
    expect(activeTeam(db, ann, "u1").id).toBe("u1");
    // With an authenticator app, Bo is back in.
    db.update(user)
      .set({ twoFactorEnabled: true })
      .where(eq(user.id, "u2"))
      .run();
    expect(hasTwoFactor(db, "u2")).toBe(true);
    expect(activeTeam(db, bo, "u1").id).toBe("u1");
    expect(teamsOf(db, "u2").map((t) => t.id)).toEqual(["u2", "u1"]);
    expect(otherMemberships(db, "u2")[0].needsTwoFactor).toBe(false);
    expect(teamMembers(db, "u1").map((m) => m.twoFactor)).toEqual([
      false,
      true,
    ]);
  });

  it("finds one team the way the list does: own, off the team, no two-factor", () => {
    const db = withBo();
    const same = () => {
      for (const team of ["u1", "u2"])
        for (const person of ["u1", "u2"])
          expect(teamOf(db, person, team)).toEqual(
            teamsOf(db, person).find((t) => t.id === team),
          );
    };
    expect(teamOf(db, "u2", "u2")).toEqual({
      id: "u2",
      name: "Bo",
      role: "owner",
    });
    expect(teamOf(db, "u1", "u2")).toBeUndefined();
    same();
    expect(teamOf(db, "u2", "u1")?.role).toBe("admin");
    db.update(organization)
      .set({ requireTwoFactor: true })
      .where(eq(organization.id, "u1"))
      .run();
    same();
    expect(teamOf(db, "u2", "u1")).toBeUndefined();
    expect(teamOf(db, "u1", "u1")?.role).toBe("owner");
    db.update(user)
      .set({ twoFactorEnabled: true })
      .where(eq(user.id, "u2"))
      .run();
    same();
    expect(teamOf(db, "u2", "u1")?.role).toBe("admin");
  });

  it("deletes the own team with its members", () => {
    const db = withBo();
    deleteOwnTeam(db, "u2");
    expect(
      db
        .select({ id: organization.id })
        .from(organization)
        .all()
        .map((o) => o.id),
    ).toEqual(["u1"]);
    expect(
      db
        .select({ team: member.organizationId })
        .from(member)
        .all()
        .map((m) => m.team)
        .sort(),
    ).toEqual(["u1", "u1"]);
  });

  it("writes nothing on a read-only copy", () => {
    const { db } = testDb();
    vi.stubEnv("READ_ONLY", "1");
    expect(activeTeam(db, ann, null).id).toBe("u1");
    expect(db.select().from(organization).all()).toEqual([]);
  });
});
