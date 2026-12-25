import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { invitation, member, organization, user } from "@/db/schema";
import { INVITE_HEADER } from "./invite-link";

const sent = vi.fn(async () => undefined);
vi.mock("./mail", async (original) => ({
  ...(await original<typeof import("./mail")>()),
  sendMail: (...args: unknown[]) => sent(...(args as [])),
}));

const globals = globalThis as {
  __statossDb?: ReturnType<typeof openDb>;
  __statossAuth?: unknown;
};

/** An empty server with its own settings; auth is built again for them. */
function server(settings: Record<string, string>) {
  vi.unstubAllEnvs();
  vi.stubEnv("BETTER_AUTH_SECRET", "a-test-secret-long-enough-for-better-auth");
  for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
  globals.__statossDb = openDb(":memory:");
  globals.__statossAuth = undefined;
  sent.mockClear();
}

const APP_URL = "http://localhost:3000";
const OPEN = { APP_URL, SMTP_HOST: "smtp.example.test", SIGNUP: "open" };

beforeAll(async () => {
  server(OPEN);
  // Loading the sign-in library is not part of the first test's time.
  await import("./auth");
}, 30_000);

describe("sign-up", () => {
  it("makes the new account's own team, owned by it", async () => {
    const { auth } = await import("./auth");
    await auth.api.signUpEmail({
      body: {
        name: "Ann",
        email: "ann@example.com",
        password: "a password of some length",
      },
    });
    const { db } = globals.__statossDb!;
    const created = db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, "ann@example.com"))
      .get();
    expect(created).toBeDefined();
    expect(
      db
        .select({ id: organization.id, name: organization.name })
        .from(organization)
        .all(),
    ).toEqual([{ id: created!.id, name: "Ann" }]);
    expect(
      db
        .select({ team: member.organizationId, role: member.role })
        .from(member)
        .where(eq(member.userId, created!.id))
        .all(),
    ).toEqual([{ team: created!.id, role: "owner" }]);
  });

  it("keeps the teams endpoints closed to the web", async () => {
    const { auth } = await import("./auth");
    for (const path of [
      "create",
      "update",
      "invite-member",
      "set-active",
      "leave",
    ]) {
      const response = await auth.handler(
        new Request(`http://localhost:3000/api/auth/organization/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      expect(response.status, path).toBe(404);
    }
  });
});

describe("team invitations", () => {
  const password = "a password of some length";

  async function signedIn(name: string, email: string): Promise<Headers> {
    const { auth } = await import("./auth");
    await auth.api.signUpEmail({ body: { name, email, password } });
    globals
      .__statossDb!.db.update(user)
      .set({ emailVerified: true })
      .where(eq(user.email, email))
      .run();
    const res = await auth.api.signInEmail({
      body: { email, password },
      asResponse: true,
    });
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    return new Headers({ cookie });
  }

  function idOf(email: string): string {
    return globals
      .__statossDb!.db.select({ id: user.id })
      .from(user)
      .where(eq(user.email, email))
      .get()!.id;
  }

  it("lets the owner invite an admin or a member, never another owner, and keeps the owner", async () => {
    const { auth } = await import("./auth");
    const cy = await signedIn("Cy", "cy@example.com");
    const team = idOf("cy@example.com");
    await expect(
      auth.api.createInvitation({
        headers: cy,
        body: { email: "dee@example.com", role: "owner", organizationId: team },
      }),
    ).rejects.toThrow(/one owner/);
    const invite = await auth.api.createInvitation({
      headers: cy,
      body: { email: "dee@example.com", role: "member", organizationId: team },
    });
    expect(sent).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "dee@example.com",
        subject: "Cy invited you to Cy on StatOSS",
      }),
    );
    const dee = await signedIn("Dee", "dee@example.com");
    await auth.api.acceptInvitation({
      headers: dee,
      body: { invitationId: invite.id },
    });
    const { db } = globals.__statossDb!;
    const rows = db
      .select({ userId: member.userId, role: member.role })
      .from(member)
      .where(eq(member.organizationId, team))
      .all();
    expect(rows).toContainEqual({
      userId: idOf("dee@example.com"),
      role: "member",
    });
    const owner = db
      .select({ id: member.id })
      .from(member)
      .where(eq(member.userId, team))
      .all()
      .find(() => true)!;
    await expect(
      auth.api.updateMemberRole({
        headers: cy,
        body: { memberId: owner.id, role: "admin", organizationId: team },
      }),
    ).rejects.toThrow();
    await expect(
      auth.api.removeMember({
        headers: cy,
        body: { memberIdOrEmail: "cy@example.com", organizationId: team },
      }),
    ).rejects.toThrow();
  });

  it("lets nobody join past the server's most people", async () => {
    const { auth } = await import("./auth");
    const eve = await signedIn("Eve", "eve@example.com");
    const team = idOf("eve@example.com");
    const invite = await auth.api.createInvitation({
      headers: eve,
      body: { email: "fay@example.com", role: "member", organizationId: team },
    });
    const fay = await signedIn("Fay", "fay@example.com");
    vi.stubEnv("MAX_TEAM", "1");
    const join = () =>
      auth.api.acceptInvitation({
        headers: fay,
        body: { invitationId: invite.id },
      });
    await expect(join()).rejects.toThrow(/limit/);
    vi.stubEnv("MAX_TEAM", "2");
    await join();
    expect(
      globals
        .__statossDb!.db.select()
        .from(member)
        .where(eq(member.organizationId, team))
        .all(),
    ).toHaveLength(2);
  });
});

describe("sign-in providers", () => {
  it("keeps none of Google's or GitHub's tokens", async () => {
    const { auth } = await import("./auth");
    const { internalAdapter } = await auth.$context;
    const { sqlite, db } = globals.__statossDb!;
    const owner = db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, "ann@example.com"))
      .get()!;
    const created = await internalAdapter.createAccount({
      userId: owner.id,
      providerId: "github",
      accountId: "gh-1",
      accessToken: "gho_access",
      refreshToken: "ghr_refresh",
      idToken: "id",
    });
    await internalAdapter.updateAccount(created.id, {
      accessToken: "gho_again",
    });
    expect(
      sqlite
        .prepare(
          "SELECT access_token, refresh_token, id_token FROM account WHERE id = ?",
        )
        .get(created.id),
    ).toEqual({ access_token: null, refresh_token: null, id_token: null });
  });
});

describe("who may make an account", () => {
  const password = "a password of some length";
  const signUp = async (email: string, invite?: string) => {
    const { auth } = await import("./auth");
    return auth.api.signUpEmail({
      body: { name: email.split("@")[0], email, password },
      headers: new Headers(invite ? { [INVITE_HEADER]: invite } : {}),
    });
  };
  const people = () =>
    globals
      .__statossDb!.db.select({ email: user.email })
      .from(user)
      .all()
      .map((u) => u.email);

  it("takes the first account, then only invited addresses", async () => {
    server({ APP_URL });
    await signUp("ann@example.com");
    await expect(signUp("bo@example.com")).rejects.toThrow(
      /by invitation only/,
    );
    const { db } = globals.__statossDb!;
    const ann = db.select({ id: user.id }).from(user).get()!.id;
    db.insert(invitation)
      .values({
        id: "invite-1",
        organizationId: ann,
        email: "bo@example.com",
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() + 60_000),
        inviterId: ann,
      })
      .run();
    // Mail cannot confirm the address here, so only the link proves it.
    for (const guess of [undefined, "invite-2"])
      await expect(signUp("bo@example.com", guess)).rejects.toThrow(
        /link in the invitation/,
      );
    await signUp("bo@example.com", "invite-1");
    expect(people()).toEqual(["ann@example.com", "bo@example.com"]);
    // The refused person was given no team either.
    expect(db.select().from(organization).all()).toHaveLength(2);
  });

  it("says so with a mail server too, for an address with an account as well", async () => {
    server({ APP_URL, SMTP_HOST: "mail.example.com" });
    await signUp("ann@example.com");
    for (const email of ["bo@example.com", "ann@example.com"])
      await expect(signUp(email)).rejects.toThrow(/by invitation only/);
    expect(people()).toEqual(["ann@example.com"]);
    // Nothing went to the one refused.
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("holds Google and GitHub to the same rule", async () => {
    server({ APP_URL });
    await signUp("ann@example.com");
    const { auth } = await import("./auth");
    const { internalAdapter } = await auth.$context;
    await expect(
      internalAdapter.createOAuthUser(
        { name: "Bo", email: "bo@example.com", emailVerified: true },
        { providerId: "github", accountId: "gh-2" },
      ),
    ).rejects.toThrow(/by invitation only/);
    expect(people()).toEqual(["ann@example.com"]);
  });

  it("lets nobody take an admin's address who cannot confirm it", async () => {
    server({ APP_URL, SIGNUP: "open", ADMIN_EMAILS: "boss@example.com" });
    await signUp("ann@example.com");
    await expect(signUp("boss@example.com")).rejects.toThrow(/admin/);
    // GitHub hands over addresses it has not confirmed, and says so.
    const { auth } = await import("./auth");
    const { internalAdapter } = await auth.$context;
    await expect(
      internalAdapter.createOAuthUser(
        { name: "Boss", email: "boss@example.com", emailVerified: false },
        { providerId: "github", accountId: "gh-3" },
      ),
    ).rejects.toThrow(/admin/);
    expect(people()).toEqual(["ann@example.com"]);
  });

  it("signs in at once without a mail server, and sends no link", async () => {
    server({ APP_URL });
    const made = await signUp("ann@example.com");
    expect(made.token).toEqual(expect.any(String));
    expect(made.user.emailVerified).toBe(true);
    expect(sent).not.toHaveBeenCalled();
  });

  it("asks for the address to be confirmed with one", async () => {
    server(OPEN);
    const made = await signUp("ann@example.com");
    expect(made.token).toBeNull();
    expect(made.user.emailVerified).toBe(false);
    expect(sent).toHaveBeenCalledWith(
      expect.objectContaining({ to: "ann@example.com" }),
    );
    const { auth } = await import("./auth");
    await expect(
      auth.api.signInEmail({ body: { email: "ann@example.com", password } }),
    ).rejects.toThrow(/not verified/);
  });
});

describe("a server that was not told its address", () => {
  const HOME = "http://192.168.1.5:3000";

  /** A request as a browser on the home network sends it. */
  async function post(path: string, body: unknown, origin = HOME) {
    const { auth } = await import("./auth");
    return auth.handler(
      new Request(`${APP_URL}/api/auth${path}`, {
        method: "POST",
        headers: {
          host: new URL(HOME).host,
          origin,
          cookie: "a=b",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  }

  it("goes by the host a request came in on, and trusts no other site", async () => {
    server({ SMTP_HOST: "smtp.example.test" });
    const { auth } = await import("./auth");
    // better-auth leaves its origin checks out of test runs.
    Object.assign(await auth.$context, {
      skipOriginCheck: false,
      skipCSRFCheck: false,
    });
    const email = "ann@example.com";
    const made = await post("/sign-up/email", {
      name: "Ann",
      email,
      password: "a password of some length",
    });
    expect(made.status).toBe(200);
    sent.mockClear();

    // Neither a form on another site nor a reset link that ends on one.
    const reset = (redirectTo: string, origin?: string) =>
      post("/request-password-reset", { email, redirectTo }, origin);
    expect((await reset("/reset", "https://evil.example")).status).toBe(403);
    expect((await reset("https://evil.example/x")).status).toBe(403);
    expect(sent).not.toHaveBeenCalled();

    expect((await reset(`${HOME}/reset`)).status).toBe(200);
    expect(sent).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(`${HOME}/api/auth/reset-password/`),
      }),
    );
  });

  it("mails no link until the owner has signed in, then keeps that address", async () => {
    server({ SMTP_HOST: "smtp.example.test" });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { auth } = await import("./auth");
    const { internalAdapter, password } = await auth.$context;
    // As the admin command makes an account: no sign-up, so no address.
    const email = "ann@example.com";
    const ann = await internalAdapter.createUser(
      { name: "Ann", email, emailVerified: true },
      { method: "email" },
    );
    await internalAdapter.linkAccount({
      userId: ann.id,
      providerId: "credential",
      accountId: ann.id,
      password: await password.hash("a password of some length"),
    });
    const reset = (host: string) =>
      auth.handler(
        new Request(`http://${host}/api/auth/request-password-reset`, {
          method: "POST",
          headers: {
            host,
            origin: `http://${host}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ email, redirectTo: "/reset" }),
        }),
      );
    // Whoever asks writes the host, so nothing may be mailed on its word.
    await reset("evil.example");
    expect(sent).not.toHaveBeenCalled();
    expect(warned).toHaveBeenCalledWith(expect.stringContaining("APP_URL"));

    const signedIn = await post("/sign-in/email", {
      email,
      password: "a password of some length",
    });
    expect(signedIn.status).toBe(200);
    await reset("evil.example");
    expect(sent).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(`${HOME}/api/auth/reset-password/`),
      }),
    );
    warned.mockRestore();
  });
});
