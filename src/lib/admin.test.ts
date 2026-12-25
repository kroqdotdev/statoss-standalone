import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { invitation, user } from "@/db/schema";
import {
  adminAddresses,
  firstRun,
  isAdmin,
  onlyAdmin,
  serverOwner,
} from "./admin";
import {
  openInvitationsFor,
  setupTrouble,
  signUpOpen,
  signUpRefused,
} from "./sign-up-rules";
import { ensureOwnTeam } from "./teams";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
const T = Date.UTC(2026, 11, 25, 12);
let db: ReturnType<typeof openDb>["db"];

/** How a sign-up shows the address is the person's own. */
const mailed = { confirmed: true };
const typed = { confirmed: false };

function account(id: string, email: string, at: number, emailVerified = true) {
  const createdAt = new Date(at);
  db.insert(user)
    .values({ id, name: id, email, emailVerified, createdAt })
    .run();
  ensureOwnTeam(db, { id, name: id });
}

beforeEach(() => {
  globals.__statossDb = openDb(":memory:");
  db = globals.__statossDb.db;
});
afterEach(() => vi.unstubAllEnvs());

describe("who looks after the server", () => {
  it("is nobody before the first account, then whoever made it", () => {
    expect(firstRun()).toBe(true);
    expect(adminAddresses()).toEqual([]);
    expect(isAdmin("ann@x.test")).toBe(false);
    expect(serverOwner()).toBeUndefined();
    // The order of the rows says nothing; when they were made does.
    account("a-later", "bo@x.test", T + 1000);
    account("z-first", "ann@x.test", T);
    expect(firstRun()).toBe(false);
    expect(isAdmin("ann@X.test")).toBe(true);
    expect(isAdmin({ email: "bo@x.test" })).toBe(false);
    expect(serverOwner()?.id).toBe("z-first");
  });

  it("is ADMIN_EMAILS when given, and the first account no more", () => {
    account("first", "ann@x.test", T);
    account("second", "bo@x.test", T + 1000);
    vi.stubEnv("ADMIN_EMAILS", "Nobody@x.test, Bo@x.test");
    expect(isAdmin("bo@x.test")).toBe(true);
    // An address nobody has an account with is nobody.
    expect(isAdmin("nobody@x.test")).toBe(false);
    expect(isAdmin("ann@x.test")).toBe(false);
    // The first of them with an account owns what config.yaml describes.
    expect(serverOwner()?.id).toBe("second");
    vi.stubEnv("ADMIN_EMAILS", "nobody@x.test");
    expect(serverOwner()?.id).toBe("first");
  });

  it("is nobody whose address is not confirmed", () => {
    account("first", "ann@x.test", T, false);
    expect(isAdmin("ann@x.test")).toBe(false);
  });

  it("knows the only admin from one of several", () => {
    account("first", "ann@x.test", T);
    account("second", "bo@x.test", T + 1000);
    expect(onlyAdmin("Ann@x.test")).toBe(true);
    expect(onlyAdmin("bo@x.test")).toBe(false);
    vi.stubEnv("ADMIN_EMAILS", "ann@x.test, bo@x.test");
    expect(onlyAdmin("ann@x.test")).toBe(false);
  });
});

describe("who may make an account", () => {
  const invite = (
    id: string,
    email: string,
    status = "pending",
    expiresAt = T + 60_000,
  ) =>
    db
      .insert(invitation)
      .values({
        id,
        organizationId: "ann",
        email,
        role: "member",
        status,
        expiresAt: new Date(expiresAt),
        inviterId: "ann",
      })
      .run();

  beforeEach(() => {
    vi.useFakeTimers({ now: T });
  });
  afterEach(() => vi.useRealTimers());

  it("is the first person, whoever that is", () => {
    expect(signUpOpen(db)).toBe(true);
    expect(signUpRefused(db, "ann@x.test", typed)).toBeNull();
    account("ann", "ann@x.test", T);
    expect(signUpOpen(db)).toBe(false);
    expect(signUpRefused(db, "bo@x.test", mailed)).toMatch(
      /by invitation only/,
    );
  });

  it("is nobody while the admin the server's files name is missing", () => {
    vi.stubEnv("ADMIN_EMAIL", "ann@x.test");
    expect(signUpOpen(db)).toBe(false);
    expect(signUpRefused(db, "eve@x.test", mailed)).toMatch(/configuration/);
    account("ann", "ann@x.test", T);
    expect(setupTrouble(db)).toBeNull();
  });

  it("is then who a team invited, while the invitation is open", () => {
    account("ann", "ann@x.test", T);
    invite("i1", "bo@x.test");
    invite("i2", "cy@x.test", "canceled");
    invite("i3", "dee@x.test", "pending", T - 1);
    expect(signUpRefused(db, " Bo@X.test ", mailed)).toBeNull();
    expect(openInvitationsFor(db, "bo@x.test")).toEqual([
      { id: "i1", teamId: "ann" },
    ]);
    for (const email of ["cy@x.test", "dee@x.test", "eve@x.test"])
      expect(signUpRefused(db, email, mailed), email).not.toBeNull();
  });

  it("asks for the invitation's link when mail cannot confirm the address", () => {
    account("ann", "ann@x.test", T);
    invite("i1", "bo@x.test");
    invite("i2", "cy@x.test");
    const by = (invite?: string) =>
      signUpRefused(db, "bo@x.test", { confirmed: false, invite });
    expect(by()).toMatch(/link in the invitation/);
    expect(by("i2")).toMatch(/link in the invitation/);
    expect(by("i1")).toBeNull();
  });

  it("is an address in ADMIN_EMAILS only once it is confirmed", () => {
    account("ann", "ann@x.test", T);
    invite("i1", "bo@x.test");
    vi.stubEnv("ADMIN_EMAILS", "bo@x.test");
    const invited = { confirmed: false, invite: "i1" };
    expect(signUpRefused(db, "bo@x.test", invited)).toContain("admin");
    vi.stubEnv("SIGNUP", "open");
    expect(signUpRefused(db, "Bo@x.test", typed)).toContain("admin");
    expect(signUpRefused(db, "Bo@x.test", mailed)).toBeNull();
    expect(signUpRefused(db, "eve@x.test", typed)).toBeNull();
  });

  it("is anyone when sign-up is open", () => {
    account("ann", "ann@x.test", T);
    expect(signUpRefused(db, "eve@x.test", mailed)).not.toBeNull();
    vi.stubEnv("SIGNUP", "open");
    expect(signUpOpen(db)).toBe(true);
    expect(signUpRefused(db, "eve@x.test", typed)).toBeNull();
  });
});
