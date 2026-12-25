import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sendMail = vi.fn<(mail: unknown) => Promise<void>>(async () => {});
vi.mock("./mail", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mail")>()),
  sendMail: (mail: unknown) => sendMail(mail),
}));

const {
  couldMail,
  mayMail,
  inboxKey,
  resetMailGuard,
  ACCOUNT_MAIL_HOUR,
  SUBSCRIPTION_MAIL_HOUR,
} = await import("./mail-guard");

const HOUR = 60 * 60_000;
const T = Date.UTC(2026, 8, 25, 0);

beforeEach(() => {
  resetMailGuard();
  sendMail.mockClear();
});
afterEach(() => {
  delete process.env.ADMIN_EMAILS;
});

describe("mail to an address someone else typed in", () => {
  it("sends password resets three an hour, and turning one away uses nothing up", () => {
    const tries = [0, 1, 2, 3, 4].map((i) =>
      mayMail("reset", "a@x.com", T + i),
    );
    expect(tries).toEqual([true, true, true, false, false]);
    // The next hour has its three again, however often it was tried.
    expect(
      [0, 1, 2, 3].map((i) => mayMail("reset", "a@x.com", T + HOUR + i)),
    ).toEqual([true, true, true, false]);
  });

  it("sends sign-up links and subscription confirmations three an hour and ten a day", () => {
    for (const kind of ["verification", "subscription"] as const) {
      let sent = 0;
      for (let h = 0; h < 6; h++)
        for (let i = 0; i < 5; i++)
          if (mayMail(kind, "s@x.com", T + h * HOUR + i)) sent++;
      expect(sent).toBe(10);
      expect(mayMail(kind, "s@x.com", T + 25 * HOUR)).toBe(true);
    }
  });

  it("sends a team twenty invitations a day, and a look ahead counts nothing", () => {
    for (let i = 0; i < 20; i++) {
      const to = `p${i}@x.com`;
      expect(couldMail("invitation", to, T + i, "team-1")).toBe(true);
      expect(mayMail("invitation", to, T + i, "team-1")).toBe(true);
    }
    expect(couldMail("invitation", "late@x.com", T + 100, "team-1")).toBe(
      false,
    );
    expect(mayMail("invitation", "late@x.com", T + 100, "team-1")).toBe(false);
    // Another team has its own twenty.
    expect(mayMail("invitation", "late@x.com", T + 100, "team-2")).toBe(true);
  });

  it("treats the spellings of one inbox as one", () => {
    expect(inboxKey(" V.ictim+news@GoogleMail.com ")).toBe("victim@gmail.com");
    expect(inboxKey("first.last+x@example.com")).toBe("first.last@example.com");
    for (const a of [
      "v.ictim@gmail.com",
      "victim+1@gmail.com",
      "VICTIM@googlemail.com",
    ])
      mayMail("subscription", a, T);
    expect(mayMail("subscription", "victim@gmail.com", T)).toBe(false);
    // Each kind has its own count.
    expect(mayMail("reset", "victim@gmail.com", T)).toBe(true);
  });

  it("pauses above the hourly ceiling across all addresses and tells the admins once", () => {
    process.env.ADMIN_EMAILS = "admin@example.com";
    let allowed = 0;
    for (let i = 0; i < ACCOUNT_MAIL_HOUR.limit + 20; i++)
      if (mayMail("reset", `a${i}@example.com`, T + i)) allowed++;
    expect(allowed).toBe(ACCOUNT_MAIL_HOUR.limit);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "admin@example.com" }),
    );
  });

  it("keeps a flood of subscription confirmations from holding up sign-in mail", () => {
    process.env.ADMIN_EMAILS = "admin@example.com";
    let allowed = 0;
    for (let i = 0; i < SUBSCRIPTION_MAIL_HOUR.limit + 20; i++)
      if (mayMail("subscription", `s${i}@example.com`, T + i)) allowed++;
    expect(allowed).toBe(SUBSCRIPTION_MAIL_HOUR.limit);
    expect(sendMail).toHaveBeenCalledTimes(1);
    // Sign-up links and resets still go, and have their own ceiling.
    expect(mayMail("verification", "new@example.com", T + 5000)).toBe(true);
    expect(mayMail("reset", "owner@example.com", T + 5001)).toBe(true);
  });
});
