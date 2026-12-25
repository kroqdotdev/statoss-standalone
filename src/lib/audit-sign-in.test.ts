import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { session, user } from "@/db/schema";
import { auditEvents, describeAudit } from "./audit";
import { signInMethod } from "./audit-sign-in";
import { totpCode } from "./test-totp";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";
process.env.APP_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "1";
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
const password = "a password of some length";
const email = "ann@acme.test";
const from = { "x-forwarded-for": "203.0.113.9" };

// Loading the sign-in library is not part of the first test's time.
beforeAll(async () => {
  await import("./auth");
}, 30_000);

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

async function signUp(): Promise<string> {
  const { auth } = await import("./auth");
  await auth.api.signUpEmail({ body: { name: "Ann", email, password } });
  const db = globals.__statossDb!.db;
  db.update(user)
    .set({ emailVerified: true })
    .where(eq(user.email, email))
    .run();
  return db.select().from(user).get()!.id;
}

async function signIn(): Promise<Response> {
  const { auth } = await import("./auth");
  return auth.api.signInEmail({
    body: { email, password },
    headers: new Headers(from),
    asResponse: true,
  });
}

function log(teamId: string): string[] {
  return auditEvents(globals.__statossDb!.db, teamId)
    .reverse()
    .map((r) => `${describeAudit(r)} by ${r.actor} from ${r.address}`);
}

describe("sign-ins in the audit log", () => {
  it("logs a password sign-in, and not a wrong password", async () => {
    const { auth } = await import("./auth");
    const id = await signUp();
    await signIn();
    await expect(
      auth.api.signInEmail({ body: { email, password: "wrong one here" } }),
    ).rejects.toThrow();
    expect(log(id)).toEqual([
      "Signed in (password) by ann@acme.test from 203.0.113.9",
    ]);
  });

  it("logs two-factor on and off, and a sign-in once the code is given", async () => {
    const { auth } = await import("./auth");
    const id = await signUp();
    const headers = new Headers({ ...from, cookie: cookiesOf(await signIn()) });
    const { totpURI } = (await auth.api.enableTwoFactor({
      headers,
      body: { password },
    })) as { totpURI: string };
    const on = await auth.api.verifyTOTP({
      headers,
      body: { code: totpCode(totpURI) },
      asResponse: true,
    });
    headers.set("cookie", cookiesOf(on));

    const asked = await signIn();
    expect(await asked.json()).toMatchObject({ twoFactorRedirect: true });
    expect(log(id)).toHaveLength(2);
    await auth.api.verifyTOTP({
      headers: new Headers({ ...from, cookie: cookiesOf(asked) }),
      body: { code: totpCode(totpURI) },
    });

    await auth.api.disableTwoFactor({ headers, body: { password } });
    expect(log(id)).toEqual([
      "Signed in (password) by ann@acme.test from 203.0.113.9",
      "Turned on two-factor sign-in by ann@acme.test from 203.0.113.9",
      "Signed in (authenticator code) by ann@acme.test from 203.0.113.9",
      "Turned off two-factor sign-in by ann@acme.test from 203.0.113.9",
    ]);
  });

  it("takes a renewed session for neither a sign-in nor a reason to ask for the code", async () => {
    const { auth } = await import("./auth");
    const id = await signUp();
    const headers = new Headers({ ...from, cookie: cookiesOf(await signIn()) });
    const { totpURI } = (await auth.api.enableTwoFactor({
      headers,
      body: { password },
    })) as { totpURI: string };
    const on = await auth.api.verifyTOTP({
      headers,
      body: { code: totpCode(totpURI) },
      asResponse: true,
    });
    headers.set("cookie", cookiesOf(on));
    // Sessions are renewed once a day, when a request looks them up.
    const due = () =>
      globals
        .__statossDb!.db.update(session)
        .set({ expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60_000) })
        .run();

    due();
    await auth.api.verifyTOTP({ headers, body: { code: totpCode(totpURI) } });
    due();
    // Single sign-on's answer address, opened with no answer, looks the
    // session up and redirects.
    const acs = await auth.handler(
      new Request("http://localhost:3000/api/auth/sso/saml2/sp/acs/any", {
        headers,
      }),
    );
    expect(acs.status).toBe(302);
    expect(acs.headers.get("location")).not.toContain("two-factor");
    expect(await auth.api.getSession({ headers })).not.toBeNull();
    expect(log(id)).toEqual([
      "Signed in (password) by ann@acme.test from 203.0.113.9",
      "Turned on two-factor sign-in by ann@acme.test from 203.0.113.9",
    ]);
  });

  it("logs a password changed, or reset by link", async () => {
    const { auth } = await import("./auth");
    const id = await signUp();
    const headers = new Headers({ ...from, cookie: cookiesOf(await signIn()) });
    await auth.api.changePassword({
      headers,
      body: { currentPassword: password, newPassword: "another long password" },
    });
    await expect(
      auth.api.changePassword({
        headers,
        body: {
          currentPassword: "not the one",
          newPassword: "a third one here",
        },
      }),
    ).rejects.toThrow();
    const { verification } = await import("@/db/schema");
    globals
      .__statossDb!.db.insert(verification)
      .values({
        id: "v1",
        identifier: "reset-password:tok",
        value: id,
        expiresAt: new Date(Date.now() + 60_000),
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .run();
    await auth.handler(
      new Request("http://localhost:3000/api/auth/reset-password", {
        method: "POST",
        headers: { ...from, "content-type": "application/json" },
        body: JSON.stringify({ token: "tok", newPassword: "a reset password" }),
      }),
    );
    expect(log(id).slice(1)).toEqual([
      "Changed their password by ann@acme.test from 203.0.113.9",
      "Changed their password (reset link) by ann@acme.test from 203.0.113.9",
    ]);
  });

  it("logs a GitHub sign-in, which ends in a redirect", async () => {
    const { auth } = await import("./auth");
    const id = await signUp();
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
          return Response.json({ id: 42, login: "ann", name: "Ann", email });
        if (url === "https://api.github.com/user/emails")
          return Response.json([{ email, primary: true, verified: true }]);
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    const start = await auth.api.signInSocial({
      body: { provider: "github", callbackURL: "/app" },
      asResponse: true,
    });
    const state = new URL(
      ((await start.json()) as { url: string }).url,
    ).searchParams.get("state")!;
    const back = await auth.handler(
      new Request(
        `http://localhost:3000/api/auth/callback/github?code=c&state=${encodeURIComponent(state)}`,
        { headers: { ...from, cookie: cookiesOf(start) } },
      ),
    );
    expect(back.headers.get("location")).toBe("/app");
    expect(log(id)).toEqual([
      "Signed in (GitHub) by ann@acme.test from 203.0.113.9",
    ]);
  });

  it("names each way in", () => {
    expect(signInMethod("/callback/:id", { id: "github" }, {})).toBe("GitHub");
    expect(signInMethod("/sign-in/social", {}, { provider: "google" })).toBe(
      "Google",
    );
    expect(signInMethod("/sso/saml2/sp/acs/:providerId", {}, {})).toBe(
      "single sign-on",
    );
    expect(signInMethod("/verify-email", {}, {})).toBe("email link");
    expect(signInMethod("/update-password", {}, {})).toBeNull();
    expect(signInMethod("/organization/set-active", {}, {})).toBeNull();
  });
});
