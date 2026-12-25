import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware, isAPIError } from "better-auth/api";
import { getDrizzle } from "@/db";
import { addressOf, auditPerson, type AuditAction } from "./audit";

/*
 * Sign-ins and two-factor changes for the audit log, from the auth
 * endpoints. A plugin listed after two-factor, so that its hook runs last
 * and sees whether a session was made after all: a sign-in that is asked
 * for a code, or refused for single sign-on, has none, and is logged when
 * the code is given.
 */

const PROVIDERS: Record<string, string> = {
  google: "Google",
  github: "GitHub",
};

/** How a request that made a session signed someone in, or null. */
export function signInMethod(
  path: string,
  params: unknown,
  body: unknown,
): string | null {
  if (path === "/sign-in/email") return "password";
  if (path === "/sign-up/email") return "sign-up";
  if (path === "/verify-email") return "email link";
  if (path === "/two-factor/verify-totp") return "authenticator code";
  if (path === "/two-factor/verify-backup-code") return "backup code";
  if (
    path.startsWith("/sso/callback/") ||
    path.startsWith("/sso/saml2/sp/acs/")
  )
    return "single sign-on";
  const provider = path.startsWith("/callback/")
    ? (params as { id?: unknown } | undefined)?.id
    : path === "/sign-in/social"
      ? (body as { provider?: unknown } | undefined)?.provider
      : null;
  if (typeof provider !== "string") return null;
  return PROVIDERS[provider] ?? provider;
}

/** Where someone signed in changes or sets their password. */
const PASSWORD = new Set(["/change-password", "/set-password"]);

const VERIFY = new Set([
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
]);

export function auditPlugin() {
  return {
    id: "statoss-audit",
    hooks: {
      after: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            // A refusal did nothing; a redirect (an OAuth or SSO callback
            // ends with one) is thrown too, and may have signed someone in.
            const { returned } = ctx.context;
            if (
              returned instanceof Error &&
              !(isAPIError(returned) && returned.statusCode < 400)
            )
              return;
            const record = (
              person: { id: string; email: string },
              action: AuditAction,
              detail?: string,
            ) => {
              const headers = ctx.headers ?? ctx.request?.headers;
              auditPerson(
                getDrizzle(),
                person,
                action,
                headers ? addressOf(headers) : null,
                detail,
              );
            };
            const signedIn = ctx.context.session;
            const already = signedIn?.user;
            if (already && ctx.path === "/two-factor/disable")
              return record(already, "two-factor.off");
            if (already && PASSWORD.has(ctx.path))
              return record(already, "password.changed");
            const made = ctx.context.newSession;
            if (!made) return;
            // A session the request only looked up is renewed when it is a
            // day old and handed back as new; it is not a sign-in.
            if (made.session.id === signedIn?.session.id) return;
            // A code checked for someone signed in turns two-factor on;
            // for someone not yet in, it finishes their sign-in.
            if (already && VERIFY.has(ctx.path))
              return record(already, "two-factor.on");
            const method = signInMethod(ctx.path, ctx.params, ctx.body);
            if (method) record(made.user, "signed-in", method);
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}
