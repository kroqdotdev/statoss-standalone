import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { member, session, ssoProvider, user } from "@/db/schema";
import { lastTest, providerIdFor } from "./sso";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";
process.env.APP_URL = "http://localhost:3000";
// With a mail server, an address is proven before it signs in.
process.env.SMTP_HOST = "smtp.example.test";
process.env.SIGNUP = "open";
process.env.SSO_TRUSTED_ORIGINS = "https://idp.test";
// Route handlers read the request's cookies through next/headers.
const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({
  headers: async () => request.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock("./mail", async (original) => ({
  ...(await original<typeof import("./mail")>()),
  sendMail: () => Promise.resolve(),
}));

const globals = globalThis as {
  __statossDb?: ReturnType<typeof openDb>;
  __statossAuth?: unknown;
};
const APP = "http://localhost:3000";
const IDP = "https://idp.test";
const password = "a password of some length";

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwk: Record<string, unknown>;
/** Who the fake identity provider says is signing in. */
let person = { sub: "idp-ann", email: "ann@acme.test", name: "Ann Acme" };
let nonce: string | undefined;

beforeAll(async () => {
  keys = await generateKeyPair("RS256");
  jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
});

/** A stand-in OpenID Connect provider at https://idp.test. */
function fakeIdp() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === `${IDP}/.well-known/openid-configuration`)
        return Response.json({
          issuer: IDP,
          authorization_endpoint: `${IDP}/authorize`,
          token_endpoint: `${IDP}/token`,
          jwks_uri: `${IDP}/jwks`,
          userinfo_endpoint: `${IDP}/userinfo`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
        });
      if (url === `${IDP}/token`)
        return Response.json({
          access_token: "idp-access",
          token_type: "Bearer",
          expires_in: 3600,
          id_token: await new SignJWT({
            ...person,
            email_verified: true,
            ...(nonce ? { nonce } : {}),
          })
            .setProtectedHeader({ alg: "RS256", kid: "k1" })
            .setIssuer(IDP)
            .setAudience("client-1")
            .setSubject(person.sub)
            .setIssuedAt()
            .setExpirationTime("5m")
            .sign(keys.privateKey),
        });
      if (url === `${IDP}/jwks`) return Response.json({ keys: [jwk] });
      if (url === `${IDP}/userinfo`)
        return Response.json({ ...person, email_verified: true });
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
}

function cookiesOf(res: Response): string {
  return res.headers
    .getSetCookie()
    .filter((c) => !/max-age=0/i.test(c))
    .map((c) => c.split(";")[0])
    .join("; ");
}

async function signedUp(email: string): Promise<Headers> {
  const { auth } = await import("./auth");
  await auth.api.signUpEmail({ body: { name: "Owner", email, password } });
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

function idOf(email: string): string {
  return globals
    .__statossDb!.db.select({ id: user.id })
    .from(user)
    .where(eq(user.email, email))
    .get()!.id;
}

/** Through the identity provider and back, as a browser would go. */
async function viaSso(providerId: string): Promise<Response> {
  const { auth } = await import("./auth");
  const start = await auth.api.signInSSO({
    body: {
      providerId,
      callbackURL: "/app",
      errorCallbackURL: "/app/account/sso",
    },
    asResponse: true,
  });
  const to = new URL(((await start.json()) as { url: string }).url);
  expect(to.origin).toBe(IDP);
  nonce = to.searchParams.get("nonce") ?? undefined;
  const state = to.searchParams.get("state")!;
  return auth.handler(
    new Request(
      `${APP}/api/auth/sso/callback/${providerId}?code=c&state=${encodeURIComponent(state)}`,
      { headers: { cookie: cookiesOf(start) } },
    ),
  );
}

let owner: Headers;
let team: string;
let providerId: string;

beforeEach(async () => {
  globals.__statossDb = openDb(":memory:");
  globals.__statossAuth = undefined;
  vi.unstubAllGlobals();
  person = { sub: "idp-ann", email: "ann@acme.test", name: "Ann Acme" };
  owner = await signedUp("owner@acme.test");
  team = idOf("owner@acme.test");
  providerId = providerIdFor(team);
  fakeIdp();
  const { saveConnection } = await import("./sso-setup");
  expect(
    await saveConnection(owner, team, {
      kind: "oidc",
      domain: "acme.test",
      issuer: IDP,
      clientId: "client-1",
      clientSecret: "client-secret",
    }),
  ).toEqual({ ok: true });
  // The DNS record is checked in production; here it is taken as found.
  globals
    .__statossDb!.db.update(ssoProvider)
    .set({ domainVerified: true })
    .where(eq(ssoProvider.providerId, providerId))
    .run();
});

describe("single sign-on", () => {
  it("keeps the client secret sealed", () => {
    const raw = globals
      .__statossDb!.sqlite.prepare("SELECT oidc_config FROM sso_provider")
      .get() as { oidc_config: string };
    expect(raw.oidc_config).toMatch(/^sealed:v1:/);
    expect(raw.oidc_config).not.toContain("client-secret");
  });

  it("only shows what arrives while it is being tested, and signs nobody in", async () => {
    const res = await viaSso(providerId);
    expect(res.headers.get("location")).toContain("/app/account/sso?error=");
    expect(cookiesOf(res)).not.toContain("session_token");
    expect(lastTest(providerId)).toMatchObject({
      email: "ann@acme.test",
      name: "Ann Acme",
    });
    expect(
      globals
        .__statossDb!.db.select()
        .from(user)
        .all()
        .map((u) => u.email),
    ).toEqual(["owner@acme.test"]);
  });

  it("once on, signs people in as members of the team, working in it", async () => {
    globals.__statossDb!.db.update(ssoProvider).set({ status: "active" }).run();
    const res = await viaSso(providerId);
    expect(res.headers.get("location")).toBe("/app");
    expect(cookiesOf(res)).toContain("session_token");
    const ann = idOf("ann@acme.test");
    expect(
      globals
        .__statossDb!.db.select({ role: member.role })
        .from(member)
        .where(eq(member.organizationId, team))
        .all()
        .map((m) => m.role)
        .sort(),
    ).toEqual(["member", "owner"]);
    expect(
      globals
        .__statossDb!.db.select({ active: session.activeOrganizationId })
        .from(session)
        .where(eq(session.userId, ann))
        .get()?.active,
    ).toBe(team);
    const { auditEvents, describeAudit } = await import("./audit");
    expect(
      auditEvents(globals.__statossDb!.db, team)
        .reverse()
        .map((r) => `${r.actor}: ${describeAudit(r)}`),
    ).toEqual([
      "owner@acme.test: Signed in (password)",
      "ann@acme.test: Joined the team ann@acme.test (single sign-on)",
      "ann@acme.test: Signed in (single sign-on)",
    ]);
  });

  it("signs a private page's viewer in through the connection and hands them to the page", async () => {
    globals.__statossDb!.db.update(ssoProvider).set({ status: "active" }).run();
    const { statusPage } = await import("@/db/schema");
    const { newViewerSecret, viewerCookieName } =
      await import("./page-viewers");
    const routes = await import("./page-routes");
    globals
      .__statossDb!.db.insert(statusPage)
      .values({
        id: "private-1",
        userId: team,
        name: "Acme",
        slug: "acme-private",
        isPrivate: true,
        viewerSecret: newViewerSecret(),
        viewerDomains: ["acme.test"],
      })
      .run();
    const page = {
      ...globals
        .__statossDb!.db.select()
        .from(statusPage)
        .where(eq(statusPage.id, "private-1"))
        .get()!,
      monitors: [],
    };
    const base = routes.slugBase(page.slug);
    const form = new FormData();
    form.set("email", "ann@acme.test");
    const asked = await routes.unlockResponse(
      { page, base },
      new Request(`${base}/unlock`, { method: "POST", body: form }),
    );
    const toSso = asked.headers.get("location")!;
    expect(toSso.startsWith(`${APP}/api/viewers/sso?`)).toBe(true);
    // An address at the domain the page does not allow goes there too, so
    // the answer says nothing about who is on the list.
    const stranger = new FormData();
    stranger.set("email", "nobody@acme.test");
    globals
      .__statossDb!.db.update(statusPage)
      .set({ viewerDomains: [] })
      .where(eq(statusPage.id, page.id))
      .run();
    const unlisted = await routes.unlockResponse(
      { page: { ...page, viewerDomains: [] }, base },
      new Request(`${base}/unlock`, {
        method: "POST",
        body: stranger,
        headers: { "x-forwarded-for": "198.51.100.20" },
      }),
    );
    expect(unlisted.headers.get("location")).toBe(toSso);
    globals
      .__statossDb!.db.update(statusPage)
      .set({ viewerDomains: ["acme.test"] })
      .where(eq(statusPage.id, page.id))
      .run();

    const start = await import("@/app/api/viewers/sso/route");
    const out = await start.GET(new Request(toSso));
    const to = new URL(out.headers.get("location")!);
    expect(to.origin).toBe(IDP);
    nonce = to.searchParams.get("nonce") ?? undefined;
    const { auth } = await import("./auth");
    const callback = await auth.handler(
      new Request(
        `${APP}/api/auth/sso/callback/${providerId}?code=c&state=${encodeURIComponent(to.searchParams.get("state")!)}`,
        { headers: { cookie: cookiesOf(out) } },
      ),
    );
    const backTo = callback.headers.get("location")!;
    expect(backTo.startsWith("/api/viewers/sso/back?")).toBe(true);

    request.headers = new Headers({ cookie: cookiesOf(callback) });
    const back = await import("@/app/api/viewers/sso/back/route");
    // Opened without the cookie the start set, the way back hands nobody over.
    const bare = await back.GET(new Request(`${APP}${backTo}`));
    expect(bare.headers.get("location")).toBe(`${base}?viewer=sso`);
    const handed = await back.GET(
      new Request(`${APP}${backTo}`, { headers: { cookie: cookiesOf(out) } }),
    );
    const handoff = handed.headers.get("location")!;
    expect(handoff.startsWith(`${base}/unlock?handoff=`)).toBe(true);
    const opened = await routes.unlockResponse(
      { page, base },
      new Request(handoff),
    );
    expect(opened.headers.get("location")).toBe(base);
    expect(opened.headers.get("set-cookie")).toContain(
      `${viewerCookieName(page.id)}=`,
    );
    // Someone who came only to see the page joins no team and takes no seat.
    expect(
      globals
        .__statossDb!.db.select({ role: member.role })
        .from(member)
        .where(eq(member.organizationId, team))
        .all()
        .map((m) => m.role),
    ).toEqual(["owner"]);
    // Spent: the same hand-over does not open the page twice.
    const again = await routes.unlockResponse(
      { page, base },
      new Request(handoff),
    );
    expect(again.headers.get("location")).toBe(`${base}?viewer=expired`);
  });

  it("still asks for the code of someone who set up an authenticator app, and is let through when required", async () => {
    globals
      .__statossDb!.db.update(ssoProvider)
      .set({ status: "active", requireSso: true })
      .run();
    expect((await viaSso(providerId)).headers.get("location")).toBe("/app");
    globals
      .__statossDb!.db.update(user)
      .set({ twoFactorEnabled: true })
      .where(eq(user.email, "ann@acme.test"))
      .run();
    const asked = await viaSso(providerId);
    expect(asked.headers.get("location")).toBe("/login/two-factor?next=%2Fapp");
    expect(cookiesOf(asked)).not.toContain("session_token");
    expect(cookiesOf(asked)).toContain("two_factor");
  });

  it("refuses an address outside the domain", async () => {
    globals.__statossDb!.db.update(ssoProvider).set({ status: "active" }).run();
    person = { sub: "idp-eve", email: "eve@elsewhere.test", name: "Eve" };
    const res = await viaSso(providerId);
    expect(res.headers.get("location")).toContain("/app/account/sso?error=");
    expect(cookiesOf(res)).not.toContain("session_token");
  });

  it("when required, takes passwords, sign-ups and reset links away from the domain", async () => {
    const { auth } = await import("./auth");
    await auth.api.signUpEmail({
      body: { name: "Bo", email: "bo@acme.test", password },
    });
    globals
      .__statossDb!.db.update(ssoProvider)
      .set({ status: "active", requireSso: true })
      .run();
    await expect(
      auth.api.signInEmail({ body: { email: "bo@acme.test", password } }),
    ).rejects.toThrow(/single sign-on/);
    await expect(
      auth.api.signUpEmail({
        body: { name: "Cy", email: "cy@acme.test", password },
      }),
    ).rejects.toThrow(/single sign-on/);
    await expect(
      auth.api.requestPasswordReset({ body: { email: "bo@acme.test" } }),
    ).rejects.toThrow(/single sign-on/);
    // Other domains are untouched.
    await expect(
      auth.api.signUpEmail({
        body: { name: "Di", email: "di@other.test", password },
      }),
    ).resolves.toBeTruthy();
  });
});

describe("the setup link", () => {
  const DAY = 24 * 60 * 60 * 1000;

  it("sets the connection up in its maker's name, and leaves no session behind", async () => {
    const { removeConnection, saveConnection } = await import("./sso-setup");
    const { asMaker, linkByToken, makeSetupLink } = await import("./sso-link");
    const { db } = globals.__statossDb!;
    expect(await removeConnection(owner, providerId)).toEqual({ ok: true });
    const sessions = () => db.select().from(session).all().length;
    const before = sessions();
    const { token } = makeSetupLink(
      db,
      team,
      idOf("owner@acme.test"),
      "it@acme.test",
      Date.now(),
    );
    const open = linkByToken(db, token, Date.now());
    expect(open).toMatchObject({
      teamId: team,
      maker: { email: "owner@acme.test" },
    });
    expect(
      await asMaker(open!, (headers) =>
        saveConnection(headers, team, {
          kind: "oidc",
          domain: "acme.test",
          issuer: IDP,
          clientId: "client-1",
          clientSecret: "client-secret",
        }),
      ),
    ).toEqual({ ok: true });
    expect(
      db
        .select()
        .from(ssoProvider)
        .where(eq(ssoProvider.providerId, providerId))
        .get(),
    ).toMatchObject({ organizationId: team, status: "pending" });
    expect(sessions()).toBe(before);
  });

  it("works for 7 days, once, from a maker who still manages the team", async () => {
    const {
      linkByToken,
      makeSetupLink,
      spendSetupLink,
      wasSpent,
      withdrawSetupLinks,
    } = await import("./sso-link");
    const { db } = globals.__statossDb!;
    const now = Date.now();
    const maker = idOf("owner@acme.test");
    const first = makeSetupLink(db, team, maker, null, now);
    // A second link withdraws the first.
    const second = makeSetupLink(db, team, maker, null, now);
    expect(linkByToken(db, first.token, now)).toBeNull();
    expect(linkByToken(db, second.token, now)).not.toBeNull();
    expect(linkByToken(db, second.token, now + 8 * DAY)).toBeNull();
    expect(linkByToken(db, "not-a-real-token-at-all-really", now)).toBeNull();
    // A maker who no longer manages the team takes the link with them.
    db.update(member)
      .set({ role: "member" })
      .where(eq(member.userId, maker))
      .run();
    expect(linkByToken(db, second.token, now)).toBeNull();
    db.update(member)
      .set({ role: "owner" })
      .where(eq(member.userId, maker))
      .run();
    expect(linkByToken(db, second.token, now)).not.toBeNull();
    spendSetupLink(db, second.link.id, now);
    expect(linkByToken(db, second.token, now)).toBeNull();
    expect(wasSpent(db, second.token)).toBe(true);
    const third = makeSetupLink(db, team, maker, null, now);
    withdrawSetupLinks(db, team, now);
    expect(linkByToken(db, third.token, now)).toBeNull();
    expect(wasSpent(db, third.token)).toBe(false);
  });
});

describe("the plugin's endpoints", () => {
  it("are closed to the web for setting up, open for signing in", async () => {
    const { auth } = await import("./auth");
    const call = (path: string, method = "POST") =>
      auth.handler(
        new Request(`${APP}/api/auth${path}`, {
          method,
          headers: {
            cookie: owner.get("cookie") ?? "",
            "content-type": "application/json",
          },
          body: method === "POST" ? JSON.stringify({ providerId }) : undefined,
        }),
      );
    for (const path of [
      "/sso/register",
      "/sso/update-provider",
      "/sso/delete-provider",
      "/sso/request-domain-verification",
      "/sso/verify-domain",
    ])
      expect((await call(path)).status, path).toBe(404);
    expect((await call("/sso/providers", "GET")).status).toBe(404);
    expect(
      (await call(`/sso/saml2/sp/metadata?providerId=${providerId}`, "GET"))
        .status,
    ).not.toBe(404);
  });
});

describe("single sign-on over SAML", () => {
  it("reads the sign-in address and the certificate's date from metadata", async () => {
    const { readSamlMetadata } = await import("./sso-setup");
    const { testIdpMetadata } = await import("./test-saml");
    const read = readSamlMetadata(testIdpMetadata());
    expect(read?.ssoUrl).toBe("https://idp.test/saml/sso");
    expect(read?.certExpiresAt?.getUTCFullYear()).toBe(2036);
    expect(
      readSamlMetadata(testIdpMetadata(undefined, "http://idp.test/sso")),
    ).toBeNull();
  });

  it("saves a connection from metadata, sealed, with the certificate's date", async () => {
    const { removeConnection, saveConnection } = await import("./sso-setup");
    const { testIdpMetadata } = await import("./test-saml");
    await removeConnection(owner, providerId);
    expect(
      await saveConnection(owner, team, {
        kind: "okta",
        domain: "acme.test",
        metadataXml: testIdpMetadata(),
      }),
    ).toEqual({ ok: true });
    const row = globals.__statossDb!.db.select().from(ssoProvider).get()!;
    expect(row).toMatchObject({ kind: "okta", status: "pending" });
    expect(row.certExpiresAt?.getUTCFullYear()).toBe(2036);
    const raw = globals
      .__statossDb!.sqlite.prepare("SELECT saml_config FROM sso_provider")
      .get() as { saml_config: string };
    expect(raw.saml_config).toMatch(/^sealed:v1:/);
  });

  it("warns the team 30 and 7 days before the certificate runs out, once each", async () => {
    const mail = await import("./mail");
    const sent = vi.spyOn(mail, "sendMail");
    const { warnExpiringCertificates } = await import("./sso-mail");
    const day = 24 * 60 * 60_000;
    const now = Date.now();
    const set = (days: number) =>
      globals
        .__statossDb!.db.update(ssoProvider)
        .set({ status: "active", certExpiresAt: new Date(now + days * day) })
        .run();
    set(20);
    await warnExpiringCertificates(globals.__statossDb!.db, now);
    await warnExpiringCertificates(globals.__statossDb!.db, now);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][0]).toMatchObject({
      to: "owner@acme.test",
      subject: expect.stringMatching(/^The SAML certificate for acme\.test/),
    });
    set(5);
    await warnExpiringCertificates(globals.__statossDb!.db, now);
    await warnExpiringCertificates(globals.__statossDb!.db, now);
    expect(sent).toHaveBeenCalledTimes(2);
  });
});

describe("what an identity provider publishes", () => {
  it("is not read from a private address where those are refused, nor over plain http", async () => {
    vi.stubEnv("ALLOW_PRIVATE_TARGETS", "0");
    const { fetchIdpDocument } = await import("./sso-fetch");
    for (const url of [
      "https://127.0.0.1/metadata",
      "https://10.1.2.3/.well-known/openid-configuration",
      "https://localhost/metadata",
      "https://[::1]/metadata",
      "http://idp.example/metadata",
    ])
      await expect(fetchIdpDocument(url), url).rejects.toThrow(
        /private network|https/,
      );
  });

  it("signs nobody in through an SSO path that names no connection", async () => {
    const { ssoCallbackProvider, ssoSignInAllowed } = await import("./sso");
    expect(ssoCallbackProvider({ path: "/sso/callback" })).toBe("");
    expect(ssoSignInAllowed("", { email: "ann@acme.test" })).toBe(false);
    expect(ssoCallbackProvider({ path: "/callback/github" })).toBeNull();
  });
});
