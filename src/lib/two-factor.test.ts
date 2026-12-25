import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { session, twoFactor, user } from "@/db/schema";
import { totpCode } from "./test-totp";
import { localPath, twoFactorPath } from "./two-factor-path";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";
process.env.APP_URL = "http://localhost:3000";
// With a mail server, an address is proven before it signs in.
process.env.SMTP_HOST = "smtp.example.test";
process.env.SIGNUP = "open";
process.env.GITHUB_CLIENT_ID = "gh-client";
process.env.GITHUB_CLIENT_SECRET = "gh-secret";
vi.mock("./mail", async (original) => ({
  ...(await original<typeof import("./mail")>()),
  sendMail: () => Promise.resolve(),
}));

const globals = globalThis as {
  __statossDb?: ReturnType<typeof openDb>;
  __statossAuth?: unknown;
};
const APP = "http://localhost:3000";
const password = "a password of some length";

beforeEach(() => {
  globals.__statossDb = openDb(":memory:");
  globals.__statossAuth = undefined;
  vi.unstubAllGlobals();
});

function cookiesOf(res: Response): string {
  return res.headers
    .getSetCookie()
    .filter((c) => !/max-age=0/i.test(c))
    .map((c) => c.split(";")[0])
    .join("; ");
}

async function signedUp(email: string): Promise<Headers> {
  const { auth } = await import("./auth");
  await auth.api.signUpEmail({ body: { name: "Ann", email, password } });
  globals
    .__statossDb!.db.update(user)
    .set({ emailVerified: true })
    .where(eq(user.email, email))
    .run();
  const res = await auth.api.signInEmail({
    body: { email, password },
    asResponse: true,
  });
  return new Headers({ cookie: cookiesOf(res) });
}

/**
 * Sets up the app and confirms it with a first code, as the account page
 * does. The confirmation replaces the session; its cookie is kept in
 * `headers` for the calls that follow.
 */
async function withApp(headers: Headers, body = { password }): Promise<string> {
  const { auth } = await import("./auth");
  const { totpURI } = (await auth.api.enableTwoFactor({ headers, body })) as {
    totpURI: string;
  };
  const res = await auth.api.verifyTOTP({
    headers,
    body: { code: totpCode(totpURI) },
    asResponse: true,
  });
  headers.set("cookie", cookiesOf(res));
  return totpURI;
}

describe("two-factor sign-in", () => {
  it("is on only once the app's first code is right", async () => {
    const { auth } = await import("./auth");
    const headers = await signedUp("ann@x.test");
    const { totpURI } = (await auth.api.enableTwoFactor({
      headers,
      body: { password },
    })) as { totpURI: string; backupCodes: string[] };
    const row = () =>
      globals.__statossDb!.db.select().from(user).get()!.twoFactorEnabled;
    expect(row()).toBe(false);
    await expect(
      auth.api.verifyTOTP({ headers, body: { code: "000000" } }),
    ).rejects.toThrow();
    expect(row()).toBe(false);
    await auth.api.verifyTOTP({ headers, body: { code: totpCode(totpURI) } });
    expect(row()).toBe(true);
    // The secret is stored encrypted, not as the app's base32.
    const secret = new URL(totpURI).searchParams.get("secret")!;
    expect(
      globals.__statossDb!.db.select().from(twoFactor).get()!.secret,
    ).not.toContain(secret);
  });

  it("asks for the code after the password, and signs in with it", async () => {
    const { auth } = await import("./auth");
    const uri = await withApp(await signedUp("ann@x.test"));
    const first = await auth.api.signInEmail({
      body: { email: "ann@x.test", password },
      asResponse: true,
    });
    expect(await first.json()).toMatchObject({ twoFactorRedirect: true });
    const challenge = new Headers({ cookie: cookiesOf(first) });
    expect(challenge.get("cookie")).toContain("two_factor");
    expect(challenge.get("cookie")).not.toContain("session_token");
    await expect(
      auth.api.verifyTOTP({ headers: challenge, body: { code: "123456" } }),
    ).rejects.toThrow();
    const done = await auth.api.verifyTOTP({
      headers: challenge,
      body: { code: totpCode(uri) },
      asResponse: true,
    });
    expect(done.status).toBe(200);
    expect(cookiesOf(done)).toContain("session_token");
  });

  it("asks for it after GitHub too, unless the browser is trusted", async () => {
    const { auth } = await import("./auth");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.startsWith("https://github.com/login/oauth/access_token"))
          return Response.json({
            access_token: "gho_test",
            token_type: "bearer",
            scope: "read:user,user:email",
          });
        if (url === "https://api.github.com/user")
          return Response.json({
            id: 42,
            login: "bo",
            name: "Bo",
            email: "bo@x.test",
            avatar_url: "",
          });
        if (url === "https://api.github.com/user/emails")
          return Response.json([
            { email: "bo@x.test", primary: true, verified: true },
          ]);
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    const viaGitHub = async (cookie = "") => {
      const start = await auth.api.signInSocial({
        body: { provider: "github", callbackURL: "/app/account?tab=team" },
        asResponse: true,
      });
      const state = new URL(
        ((await start.json()) as { url: string }).url,
      ).searchParams.get("state")!;
      return auth.handler(
        new Request(
          `${APP}/api/auth/callback/github?code=c&state=${encodeURIComponent(state)}`,
          {
            headers: {
              cookie: [cookiesOf(start), cookie].filter(Boolean).join("; "),
            },
          },
        ),
      );
    };

    // Without an app, straight in.
    const plain = await viaGitHub();
    expect(plain.headers.get("location")).toBe("/app/account?tab=team");
    const signedIn = new Headers({ cookie: cookiesOf(plain) });
    const uri = await withApp(signedIn, {} as { password: string });
    const sessions = () =>
      globals.__statossDb!.db.select().from(session).all().length;

    // With one, to the code page, and no session is left behind.
    const before = sessions();
    const asked = await viaGitHub();
    expect(asked.headers.get("location")).toBe(
      `/login/two-factor?next=${encodeURIComponent("/app/account?tab=team")}`,
    );
    expect(cookiesOf(asked)).toContain("two_factor");
    expect(cookiesOf(asked)).not.toContain("session_token");
    expect(sessions()).toBe(before);

    // The code, with "trust this browser".
    const done = await auth.api.verifyTOTP({
      headers: new Headers({ cookie: cookiesOf(asked) }),
      body: { code: totpCode(uri), trustDevice: true },
      asResponse: true,
    });
    const trust = done.headers
      .getSetCookie()
      .find((c) => c.includes("trust_device"))!
      .split(";")[0];

    // A trusted browser goes straight through, and a forged trust does not.
    const trusted = await viaGitHub(trust);
    expect(trusted.headers.get("location")).toBe("/app/account?tab=team");
    expect(cookiesOf(trusted)).toContain("session_token");
    const forged = await viaGitHub(trust.replace(/=.{4}/, "=AAAA"));
    expect(forged.headers.get("location")).toContain("/login/two-factor");
  });
});

describe("where a sign-in goes on to", () => {
  it("is a path on this site, as a browser reads it", () => {
    expect(localPath("/app/account?tab=team")).toBe("/app/account?tab=team");
    for (const away of [
      "//evil.test",
      "/\\evil.test",
      "/\t/evil.test",
      "/..//evil.test",
      "/a/..//evil.test",
      "https://evil.test/app",
      "app",
      "",
    ])
      expect(localPath(away), away).toBeNull();
    expect(twoFactorPath("/\\evil.test")).toBe("/login/two-factor");
  });
});

describe("the other ways in", () => {
  it("asks a verification link's sign-in for the code too", async () => {
    const { auth } = await import("./auth");
    const { createEmailVerificationToken } = await import("better-auth/api");
    await auth.api.signUpEmail({
      body: { name: "Cy", email: "cy@x.test", password },
    });
    // Set up earlier, then the address came up for confirming again.
    globals
      .__statossDb!.db.update(user)
      .set({ twoFactorEnabled: true })
      .where(eq(user.email, "cy@x.test"))
      .run();
    const link = async (callbackURL?: string) =>
      auth.handler(
        new Request(
          `${APP}/api/auth/verify-email?token=${await createEmailVerificationToken(
            process.env.BETTER_AUTH_SECRET!,
            "cy@x.test",
          )}${callbackURL ? `&callbackURL=${encodeURIComponent(callbackURL)}` : ""}`,
        ),
      );
    const redirected = await link("/app");
    expect(redirected.headers.get("location")).toBe(
      "/login/two-factor?next=%2Fapp",
    );
    expect(cookiesOf(redirected)).not.toContain("session_token");
    globals
      .__statossDb!.db.update(user)
      .set({ emailVerified: false })
      .where(eq(user.email, "cy@x.test"))
      .run();
    const answered = await link();
    expect(await answered.json()).toMatchObject({ twoFactorRedirect: true });
    expect(cookiesOf(answered)).not.toContain("session_token");
  });

  it("does not sign out someone who changes their password", async () => {
    const { auth } = await import("./auth");
    const headers = await signedUp("dee@x.test");
    await withApp(headers);
    const signedIn = async (res: Response) =>
      Boolean(
        await auth.api.getSession({
          headers: new Headers({ cookie: cookiesOf(res) }),
        }),
      );
    const changed = await auth.api.changePassword({
      headers,
      body: {
        currentPassword: password,
        newPassword: "another long password",
        revokeOtherSessions: true,
      },
      asResponse: true,
    });
    expect(changed.status).toBe(200);
    expect(await signedIn(changed)).toBe(true);
  });
});
