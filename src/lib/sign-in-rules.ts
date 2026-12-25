import { createHmac } from "node:crypto";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie, expireCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import { getDrizzle } from "@/db";
import { env } from "./env";
import { INVITE_HEADER, inviteId } from "./invite-link";
import { signUpRefused } from "./sign-up-rules";
import { requiredConnection } from "./sso";
import { twoFactorPath } from "./two-factor-path";

/*
 * What every sign-in passes besides its own check (src/lib/auth.ts).
 *
 * Single sign-on required for an address's domain: a password, Google or
 * GitHub is refused for it, and so are sign-up and a password reset.
 *
 * Two-factor sign-in with an authenticator app, through better-auth's
 * two-factor plugin. The plugin asks for the code after a password
 * sign-in only; afterSignIn asks for it after any other way in that makes
 * a session (Google and GitHub, their ID tokens, a verification link), so
 * a team that requires two-factor cannot be entered past it. The page
 * that takes the code is /login/two-factor. Single sign-on is asked too:
 * whoever set up an authenticator app keeps it, whatever the identity
 * provider does.
 */

/** Where the address is in the body of the endpoints that take one. */
const TAKES_ADDRESS = new Set([
  "/sign-in/email",
  "/sign-up/email",
  "/request-password-reset",
]);

/** The refusal an address under a required connection gets. */
export const SSO_REQUIRED = "SSO_REQUIRED";

/**
 * Before a password sign-in, a sign-up or a reset link: refused when the
 * address's domain signs in only through its team's identity provider, and
 * a sign-up when the server does not take the address. The hook that makes
 * the user refuses that one too (auth.ts), but where addresses are
 * confirmed by mail better-auth answers it as if a mail were on its way.
 */
export const beforeSignIn = createAuthMiddleware(async (ctx) => {
  if (!TAKES_ADDRESS.has(ctx.path)) return;
  const email = (ctx.body as { email?: unknown } | undefined)?.email;
  if (typeof email !== "string") return;
  if (requiredConnection(getDrizzle(), email))
    throw new APIError("FORBIDDEN", {
      code: SSO_REQUIRED,
      message: "This address signs in with single sign-on.",
    });
  if (ctx.path !== "/sign-up/email") return;
  const why = signUpRefused(getDrizzle(), email, {
    confirmed: env.smtp !== undefined,
    invite: inviteId(ctx.headers?.get(INVITE_HEADER)),
  });
  if (why) throw new APIError("FORBIDDEN", { message: why });
});

/**
 * The ways in, other than the password, that make a session: an OAuth
 * callback, a Google or GitHub ID token handed to /sign-in/social, a
 * verification link, and single sign-on's OIDC callback and SAML answer.
 * Only these: other endpoints set a session cookie for someone already
 * signed in (a password change, a team switch), and challenging those
 * would sign them out.
 */
function signsIn(path: string): boolean {
  return (
    path.startsWith("/callback/") ||
    path === "/sign-in/social" ||
    path === "/verify-email" ||
    viaSso(path)
  );
}

/** Single sign-on's own ways in, which a required connection must allow. */
function viaSso(path: string): boolean {
  return (
    path.startsWith("/sso/callback/") || path.startsWith("/sso/saml2/sp/acs/")
  );
}

/** The plugin's cookie names and its default lifetimes. */
const TWO_FACTOR_COOKIE = "two_factor";
const TRUST_DEVICE_COOKIE = "trust_device";
const CHALLENGE_SECONDS = 600;
/** How long "trust this browser" lasts: 30 days, the plugin's default. */
export const TRUST_DEVICE_SECONDS = 30 * 24 * 60 * 60;

/** The path and query of a redirect, when it points at this site. */
function sameSitePath(location: string | null, appUrl: string): string | null {
  if (!location) return null;
  try {
    const base = new URL(appUrl);
    const url = new URL(location, base);
    if (url.origin !== base.origin) return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

/** The plugin's trust-device token for a person and an identifier. */
function trustToken(secret: string, userId: string, identifier: string) {
  return createHmac("sha256", secret)
    .update(`${userId}!${identifier}`)
    .digest("base64url");
}

/**
 * After a sign-in other than the password. An address under a required
 * connection is signed out again and sent to sign in with single sign-on.
 * Someone with an authenticator app has the session it made dropped, the
 * plugin's challenge cookie set as its own password hook does, and goes to
 * the code page instead of where they were headed (or, for a sign-in
 * answered with JSON, is told to, as the plugin tells the login form). A
 * browser trusted in the last 30 days goes through, and its trust is
 * renewed, as with a password.
 */
export const afterSignIn = createAuthMiddleware(async (ctx) => {
  if (!signsIn(ctx.path)) return;
  const made = ctx.context.newSession;
  // A session the request only looked up, renewed because it was a day
  // old, comes back as new too; it is the same one, not a sign-in.
  if (made && made.session.id === ctx.context.session?.session.id) return;
  if (
    made &&
    !viaSso(ctx.path) &&
    requiredConnection(getDrizzle(), made.user.email)
  ) {
    deleteSessionCookie(ctx, true);
    await ctx.context.internalAdapter.deleteSession(made.session.token);
    ctx.context.setNewSession(null);
    if (!ctx.context.responseHeaders?.get("location"))
      throw new APIError("FORBIDDEN", {
        code: SSO_REQUIRED,
        message: "This address signs in with single sign-on.",
      });
    ctx.setHeader("location", "/login/sso?error=required");
    return;
  }
  const user = made?.user as { id: string; twoFactorEnabled?: boolean | null };
  if (!made || !user?.twoFactorEnabled) return;
  const { internalAdapter, secret } = ctx.context;

  const trust = ctx.context.createAuthCookie(TRUST_DEVICE_COOKIE, {
    maxAge: TRUST_DEVICE_SECONDS,
  });
  const trusted = await ctx.getSignedCookie(trust.name, secret);
  if (trusted) {
    const [token, identifier] = trusted.split("!");
    const record =
      token && identifier && token === trustToken(secret, user.id, identifier)
        ? await internalAdapter.findVerificationValue(identifier)
        : null;
    if (record && record.value === user.id && record.expiresAt > new Date()) {
      await internalAdapter.deleteVerificationByIdentifier(identifier);
      const renewed = `trust-device-${generateRandomString(32)}`;
      await internalAdapter.createVerificationValue({
        value: user.id,
        identifier: renewed,
        expiresAt: new Date(Date.now() + TRUST_DEVICE_SECONDS * 1000),
      });
      await ctx.setSignedCookie(
        trust.name,
        `${trustToken(secret, user.id, renewed)}!${renewed}`,
        secret,
        trust.attributes,
      );
      return;
    }
    expireCookie(ctx, trust);
  }

  deleteSessionCookie(ctx, true);
  await internalAdapter.deleteSession(made.session.token);
  ctx.context.setNewSession(null);
  const challenge = ctx.context.createAuthCookie(TWO_FACTOR_COOKIE, {
    maxAge: CHALLENGE_SECONDS,
  });
  const identifier = `2fa-${generateRandomString(20)}`;
  const expiresAt = new Date(Date.now() + CHALLENGE_SECONDS * 1000);
  await internalAdapter.createVerificationValue({
    value: user.id,
    identifier,
    expiresAt,
  });
  await internalAdapter.createVerificationValue({
    value: "0",
    identifier: `2fa-attempts-${identifier}`,
    expiresAt,
  });
  await ctx.setSignedCookie(
    challenge.name,
    identifier,
    secret,
    challenge.attributes,
  );
  const location = ctx.context.responseHeaders?.get("location") ?? null;
  if (!location)
    return ctx.json({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
  ctx.setHeader(
    "location",
    twoFactorPath(sameSitePath(location, env.appUrl.replace(/\/$/, ""))),
  );
});
