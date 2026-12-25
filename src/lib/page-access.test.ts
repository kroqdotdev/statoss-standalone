import { describe, expect, it } from "vitest";
import {
  hashPassword,
  pageToken,
  requestUnlocked,
  unlockCookie,
  unlockCookieName,
  verifyPassword,
  viewerUnlocked,
} from "./page-access";

process.env.BETTER_AUTH_SECRET ??= "test-secret";

/** A page as the lock reads it, open unless a password is given. */
function page(id: string, passwordHash: string | null) {
  return {
    id,
    userId: "u1",
    passwordHash,
    embedKey: null,
    isPrivate: false,
    viewerSecret: null,
    viewerDomains: [],
    viewerNetworks: [],
  };
}

describe("page passwords", () => {
  it("hashes and verifies, and refuses the wrong one", () => {
    const hash = hashPassword("open sesame");
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(verifyPassword("open sesame", hash)).toBe(true);
    expect(verifyPassword("open sesam", hash)).toBe(false);
    expect(verifyPassword("x", "garbage")).toBe(false);
  });

  it("opens a locked page to the key its owner chose, and to no other", () => {
    const locked = { ...page("p1", hashPassword("pw")), embedKey: "wall-tv" };
    const asked = (key: string) =>
      requestUnlocked(
        locked,
        new Request(`https://acme.example/badge.svg?key=${key}`),
      );
    expect(asked("wall-tv")).toBe(true);
    expect(asked("wall-t")).toBe(false);
    expect(viewerUnlocked(locked, undefined, "wall-tv")).toBe(true);
    // It is a key for links, never a cookie.
    expect(viewerUnlocked(locked, "wall-tv", undefined)).toBe(false);
  });

  it("opens an unlocked page to anyone, and a locked one to the cookie or key", () => {
    const open = page("p1", null);
    const locked = page("p1", hashPassword("pw"));
    const token = pageToken(locked);
    const bare = new Request("https://acme.example/status.json");
    expect(requestUnlocked(open, bare)).toBe(true);
    expect(requestUnlocked(locked, bare)).toBe(false);
    expect(
      requestUnlocked(
        locked,
        new Request(`https://acme.example/status.json?key=${token}`),
      ),
    ).toBe(true);
    expect(
      requestUnlocked(
        locked,
        new Request("https://acme.example/", {
          headers: { cookie: `${unlockCookieName("p1")}=${token}; other=1` },
        }),
      ),
    ).toBe(true);
    expect(
      requestUnlocked(
        locked,
        new Request("https://acme.example/", {
          headers: { cookie: `${unlockCookieName("p1")}=nope` },
        }),
      ),
    ).toBe(false);
    expect(viewerUnlocked(locked, token, undefined)).toBe(true);
    expect(viewerUnlocked(locked, undefined, token)).toBe(true);
    expect(viewerUnlocked(locked, undefined, ["x"])).toBe(false);
  });

  it("turns every old token into nothing when the password changes", () => {
    const before = page("p1", hashPassword("a"));
    const after = page("p1", hashPassword("b"));
    expect(pageToken(before)).not.toBe(pageToken(after));
    expect(unlockCookie(before, true)).toContain("Secure");
    expect(unlockCookie(before, false)).not.toContain("Secure");
    expect(unlockCookie(before, true)).toContain(pageToken(before));
  });
});
