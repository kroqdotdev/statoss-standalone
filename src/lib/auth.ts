import { serverLimits } from "./server-limits";
import { sso } from "@better-auth/sso";
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import { APIError } from "better-auth/api";
import { captcha, organization, twoFactor } from "better-auth/plugins";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { eq } from "drizzle-orm";
import { nextCookies } from "better-auth/next-js";
import { getDrizzle } from "@/db";
import { saveSetting } from "@/db/settings";
import { addressOf, auditPerson } from "./audit";
import { auditPlugin } from "./audit-sign-in";
import * as schema from "@/db/schema";
import { resetPasswordEmail, verificationEmail } from "./emails/account";
import { logLinkInDev } from "./dev-links";
import { env } from "./env";
import { sendInvitationMail } from "./invitations";
import { trustedProxies } from "./trusted-proxies";
import { serverOwner } from "./admin";
import { setting } from "./settings";
import { signUpRefused } from "./sign-up-rules";
import { noreplyFrom, sendMail } from "./mail";
import { mayMail } from "./mail-guard";
import { ensureOwnTeam, INVITATION_DAYS, MAX_PENDING_INVITES } from "./teams";
import {
  afterSignIn,
  beforeSignIn,
  TRUST_DEVICE_SECONDS,
} from "./sign-in-rules";
import { INVITE_HEADER, inviteId } from "./invite-link";
import { viewerSsoNonce } from "./page-viewers";
import {
  isMember,
  markViewingOnly,
  provisionSsoUser,
  ssoCallbackProvider,
  ssoSignInAllowed,
  ssoTeamFor,
} from "./sso";

/**
 * With Turnstile set up, the forms that send mail to a typed-in address
 * must come from a person: sign-up, password reset and the link sent again.
 * Signing in needs no check; the address limits cover the link it resends.
 */
function captchaPlugin(): BetterAuthPlugin[] {
  if (!env.turnstile) return [];
  return [
    captcha({
      provider: "cloudflare-turnstile",
      secretKey: env.turnstile.secretKey,
      endpoints: [
        "/sign-up/email",
        "/request-password-reset",
        "/send-verification-email",
      ],
      allowedHostnames: [new URL(env.appUrl).hostname],
    }),
  ];
}

/** What `allowedHosts: ["*"]` makes better-auth trust: every site. */
const ANY_ORIGIN = new Set(["http://*", "https://*"]);

/**
 * A server that was not told its address answers on any host, and
 * better-auth then trusts any site too: a reset link asked for by a
 * stranger could hand its token on to their own. Only the host the request
 * came in on is trusted, over either scheme, since a proxy may end TLS.
 */
function ownHostPlugin(): BetterAuthPlugin[] {
  if (env.givenAppUrl) return [];
  return [
    {
      id: "own-host",
      onRequest: async (_request, ctx) => {
        const { host } = new URL(ctx.baseURL);
        ctx.trustedOrigins = [
          ...ctx.trustedOrigins.filter((o) => !ANY_ORIGIN.has(o)),
          `https://${host}`,
          `http://${host}`,
        ];
      },
    },
  ];
}

/** Roles arrive as one name or a comma list. */
function rolesIn(role: string): string[] {
  return role.split(",").map((r) => r.trim());
}

function refuse(message: string): never {
  throw new APIError("FORBIDDEN", { message });
}

/**
 * Teams. Every account owns one, made with the account (see teams.ts), and
 * nobody makes others. Others join by invitation, up to the server's most.
 * A team keeps exactly one owner, the account itself: nobody is invited or
 * promoted to owner, and the owner is never removed. No team is deleted
 * except with its owner's account.
 */
function teamsPlugin() {
  return organization({
    allowUserToCreateOrganization: false,
    disableOrganizationDeletion: true,
    membershipLimit: () => serverLimits().maxTeam,
    invitationLimit: () => MAX_PENDING_INVITES,
    invitationExpiresIn: INVITATION_DAYS * 24 * 60 * 60,
    cancelPendingInvitationsOnReInvite: true,
    requireEmailVerificationOnInvitation: env.smtp !== undefined,
    sendInvitationEmail: async (data) => {
      await sendInvitationMail({
        id: data.id,
        email: data.email,
        role: data.role,
        teamId: data.organization.id,
        teamName: data.organization.name,
        inviterName: data.inviter.user.name || data.inviter.user.email,
      });
    },
    organizationHooks: {
      beforeCreateInvitation: async ({ invitation }) => {
        if (rolesIn(invitation.role).includes("owner"))
          refuse("A team has one owner. Invite an admin or a member.");
      },
      beforeUpdateMemberRole: async ({
        member,
        newRole,
        organization: org,
      }) => {
        if (member.userId === org.id)
          refuse("The owner's role does not change.");
        if (rolesIn(newRole).includes("owner")) refuse("A team has one owner.");
      },
      beforeRemoveMember: async ({ member, organization: org }) => {
        if (member.userId === org.id) refuse("The owner stays on the team.");
      },
    },
  });
}

/**
 * The teams plugin's endpoints, closed to the web: the dashboard's own
 * actions call them on the server, after their checks, and one of them
 * would let a person write whatever they like to their team's row.
 */
function closedPaths(plugin: BetterAuthPlugin): string[] {
  return Object.values(plugin.endpoints ?? {})
    .map((endpoint) => (endpoint as { path?: unknown }).path)
    .filter((path): path is string => typeof path === "string");
}

/**
 * Single sign-on for a team (src/lib/sso.ts). Strict SAML: no sign-ins the
 * identity provider starts, answers tied to our request, timestamps
 * required, deprecated algorithms refused. Membership is ours to give, in
 * provisionSsoUser, so the team's room is counted. Test sign-ins and addresses
 * outside the domain are stopped in the database hooks below: the
 * plugin's own resolver needs transactions the SQLite driver cannot hold
 * across awaits.
 */
function ssoPlugin() {
  return sso({
    domainVerification: { enabled: true, tokenPrefix: "statoss-sso" },
    organizationProvisioning: { disabled: true },
    provisionUser: provisionSsoUser,
    provisionUserOnEveryLogin: true,
    saml: {
      enableInResponseToValidation: true,
      allowIdpInitiated: false,
      requireTimestamps: true,
      algorithms: { onDeprecated: "reject" },
    },
  });
}

/**
 * The SSO plugin's endpoints that set up, change or read a connection:
 * closed to the web like the teams plugin's, and called from the
 * dashboard's own actions after their checks. Signing in, the callbacks
 * and our SAML metadata stay open.
 */
const SSO_OPEN = new Set([
  "/sign-in/sso",
  "/sso/callback/:providerId",
  "/sso/saml2/sp/acs/:providerId",
  "/sso/saml2/sp/metadata",
]);

const NO_TOKENS = { accessToken: null, refreshToken: null, idToken: null };

/** The person an account row being linked belongs to. */
function ssoPerson(row: { userId: string }): { email: string; name: string } {
  return (
    getDrizzle()
      .select({ email: schema.user.email, name: schema.user.name })
      .from(schema.user)
      .where(eq(schema.user.id, row.userId))
      .get() ?? { email: "", name: "" }
  );
}

function buildAuth() {
  const teams = teamsPlugin();
  const single = ssoPlugin();
  return betterAuth({
    appName: setting("appName"),
    // Not told where it is reached, it goes by the address each request
    // came in on, so a first start on a private network needs no setup.
    baseURL: env.givenAppUrl ?? { allowedHosts: ["*"], protocol: "auto" },
    secret: env.authSecret,
    trustedOrigins: env.ssoTrustedOrigins,
    database: drizzleAdapter(getDrizzle(), { provider: "sqlite", schema }),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: env.smtp !== undefined,
      minPasswordLength: 10,
      sendResetPassword: async ({ user, url }) => {
        logLinkInDev("password reset", url);
        // A few an hour per address, whoever asks: the answer is the same.
        if (!mayMail("reset", user.email)) return;
        const link = onOwnAddress(url);
        if (!link) return;
        await sendMail({
          from: noreplyFrom(),
          to: user.email,
          ...resetPasswordEmail(link),
        });
      },
      onPasswordReset: async ({ user }, request) => {
        auditPerson(
          getDrizzle(),
          user,
          "password.changed",
          request ? addressOf(request.headers) : null,
          "reset link",
        );
      },
    },
    emailVerification: {
      sendOnSignUp: env.smtp !== undefined,
      // A login with an unverified address sends the link again, which is
      // what the "check your email" page it lands on promises.
      sendOnSignIn: env.smtp !== undefined,
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, url }) => {
        logLinkInDev("verification", url);
        if (!mayMail("verification", user.email)) return;
        const link = onOwnAddress(url);
        if (!link) return;
        await sendMail({
          from: noreplyFrom(),
          to: user.email,
          ...verificationEmail(link),
        });
      },
    },
    socialProviders: {
      ...(env.google ? { google: env.google } : {}),
      ...(env.github ? { github: env.github } : {}),
    },
    advanced: {
      // Caddy keeps the X-Forwarded-For chain from Cloudflare (client,
      // edge); these ranges are stripped from the right so the sign-in
      // rate limit counts visitors, not Cloudflare's edge nodes.
      ipAddress: { trustedProxies: trustedProxies() },
      // A secure cookie never comes back over plain HTTP, which is how a
      // server at home is often reached.
      useSecureCookies: env.appUrl.startsWith("https://"),
    },
    databaseHooks: {
      // Signing in with Google or GitHub needs nothing from them later, so
      // their tokens are not kept.
      // A single sign-on that is only being tested, or that brings an
      // address outside its domain, makes no user, link or session.
      account: {
        create: {
          before: async (row, ctx) => {
            const providerId = ssoCallbackProvider(ctx);
            if (
              providerId !== null &&
              !ssoSignInAllowed(providerId, ssoPerson(row))
            )
              return false;
            return { data: { ...row, ...NO_TOKENS } };
          },
        },
        update: { before: async (row) => ({ data: { ...row, ...NO_TOKENS } }) },
      },
      session: {
        create: {
          before: async (row, ctx) => {
            const providerId = ssoCallbackProvider(ctx);
            if (providerId === null) return;
            const person = getDrizzle()
              .select({ email: schema.user.email, name: schema.user.name })
              .from(schema.user)
              .where(eq(schema.user.id, row.userId))
              .get();
            if (!person || !ssoSignInAllowed(providerId, person)) return false;
            const team = ssoTeamFor(providerId);
            // Only to see a private page: no member is added for it, and
            // someone not on the team starts where they would anyway.
            if (viewerSsoNonce(ctx?.headers ?? ctx?.request?.headers)) {
              markViewingOnly(row.userId);
              if (!team || !isMember(getDrizzle(), team, row.userId)) return;
            }
            // A sign-in through a team's single sign-on starts in that team.
            if (team) return { data: { ...row, activeOrganizationId: team } };
          },
          // An account config.yaml or the admin command made never signed
          // up, so its first sign-in is what tells the address.
          after: async (row, ctx) => {
            learnAddress(row.userId, ctx?.headers?.get("origin") ?? null);
          },
        },
      },
      user: {
        create: {
          before: async (row, ctx) => {
            const providerId = ssoCallbackProvider(ctx);
            if (providerId === null) {
              const typed = ctx?.path === "/sign-up/email";
              const why = signUpRefused(getDrizzle(), row.email, {
                // Typed in, it is confirmed by mail before the account can
                // be used; Google and GitHub say whether they confirmed it.
                confirmed: typed
                  ? env.smtp !== undefined
                  : row.emailVerified === true,
                invite: inviteId(ctx?.headers?.get(INVITE_HEADER)),
              });
              if (why) throw new APIError("FORBIDDEN", { message: why });
              // Without a mail server nobody could follow a link, so a
              // typed address is taken as given.
              return typed && !env.smtp
                ? { data: { ...row, emailVerified: true } }
                : undefined;
            }
            if (!ssoSignInAllowed(providerId, row)) return false;
            // The connection's domain is proven, and its identity provider
            // vouches for the address: confirmed, so a connection set up
            // again later can link to this account.
            return { data: { ...row, emailVerified: true } };
          },
          // A failure here must not fail a sign-up that has happened:
          // the dashboard makes a missing team on the first visit.
          after: async (created, ctx) => {
            learnAddress(created.id, ctx?.headers?.get("origin") ?? null);
            try {
              ensureOwnTeam(getDrizzle(), created);
            } catch (err) {
              console.error("[teams] own team not made at sign-up", err);
            }
          },
        },
      },
    },
    // Single sign-on where a team requires it, and the two-factor code
    // after Google and GitHub as well as after a password.
    hooks: { before: beforeSignIn, after: afterSignIn },
    plugins: [
      ...ownHostPlugin(),
      ...captchaPlugin(),
      teams,
      single,
      twoFactor({
        issuer: setting("appName"),
        // Someone who signs in only with Google or GitHub has no password
        // to confirm with; the session is enough for them.
        allowPasswordless: true,
        trustDeviceMaxAge: TRUST_DEVICE_SECONDS,
      }),
      // After two-factor, to log only the sign-ins that made a session.
      auditPlugin(),
      nextCookies(),
    ],
    disabledPaths: [
      ...closedPaths(teams),
      ...closedPaths(single).filter((path) => !SSO_OPEN.has(path)),
    ],
  });
}

type Auth = ReturnType<typeof buildAuth>;

const globals = globalThis as { __statossAuth?: Auth };

/**
 * Built on first use rather than at import, so that `next build` can load
 * the modules that import it without opening the database.
 */
function instance(): Auth {
  globals.__statossAuth ??= buildAuth();
  return globals.__statossAuth;
}

/**
 * A link for a mail, on the server's own address. Without APP_URL better-auth
 * builds it from the request, whose Host header anyone can write, and a
 * reset link must not lead to somebody else's host. Null while the
 * server's own address is not known: then the mail is not sent.
 */
function onOwnAddress(link: string): string | null {
  if (!env.givenAppUrl && !setting("address")) {
    console.warn(
      "[mail] a sign-in link was not sent: the server does not know its own address yet. Set APP_URL, or sign in once in a browser as the first account.",
    );
    return null;
  }
  const url = new URL(link);
  const own = new URL(env.appUrl);
  url.protocol = own.protocol;
  url.host = own.host;
  return url.href;
}

/**
 * Keeps the address the server's owner signed up or first signed in on as
 * the server's own, so links in mail and alerts work without APP_URL. An
 * admin can change it.
 */
function learnAddress(userId: string, origin: string | null): void {
  if (!origin || env.givenAppUrl || setting("address")) return;
  try {
    if (serverOwner()?.id !== userId) return;
    const saved = saveSetting(
      getDrizzle(),
      "address",
      origin,
      userId,
      Date.now(),
    );
    if ("error" in saved) console.warn(`[start] ${saved.error}`);
  } catch (err) {
    console.error("[start] the server's address was not kept", err);
  }
}

export const auth: Auth = new Proxy({} as Auth, {
  get(_target, prop) {
    const real = instance();
    const value = real[prop as keyof Auth];
    return typeof value === "function"
      ? (value as (...args: unknown[]) => unknown).bind(real)
      : value;
  },
  has(_target, prop) {
    return prop in instance();
  },
  ownKeys() {
    return Reflect.ownKeys(instance());
  },
  getOwnPropertyDescriptor(_target, prop) {
    const desc = Reflect.getOwnPropertyDescriptor(instance(), prop);
    return desc ? { ...desc, configurable: true } : undefined;
  },
});

export type Session = Auth["$Infer"]["Session"];

/** Which sign-in buttons to show. Read on the server, passed to the forms. */
export function enabledProviders(): { google: boolean; github: boolean } {
  return { google: env.google !== undefined, github: env.github !== undefined };
}
