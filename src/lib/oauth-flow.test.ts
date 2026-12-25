import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import {
  apiKey,
  app,
  appNum,
  auditEvent,
  member,
  oauthClient,
  oauthCode,
  oauthGrant,
  oauthToken,
  user,
} from "@/db/schema";
import { createApiKey, findApiKey } from "./api-keys";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

/*
 * StatOSS as an OAuth 2.1 authorization server, through its routes and the
 * consent page's action: a client registers (or names its metadata
 * document), a signed-in person approves, the client trades the code for
 * tokens, calls the MCP and the API with them, refreshes, and revokes.
 * Then everything that must be refused.
 */

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const ISS = "https://statoss.test";

const state = vi.hoisted(() => ({ person: "u1" }));

// The signed-in person is whoever state.person names.
vi.mock("@/lib/session", async () => {
  const { getDrizzle } = await import("@/db");
  const schema = await import("@/db/schema");
  const { eq: same } = await import("drizzle-orm");
  const session = () => {
    const row = getDrizzle()
      .select()
      .from(schema.user)
      .where(same(schema.user.id, state.person))
      .get()!;
    return {
      user: { id: row.id, name: row.name, email: row.email },
      session: {},
    };
  };
  return {
    READ_ONLY: "Read-only.",
    getSession: async () => session(),
    requireSession: async () => session(),
    // The person's own team, for the pages that work in one.
    requireTeam: async () => {
      const { user: person, session: info } = session();
      return {
        session: { user: person, session: info },
        team: {
          id: person.id,
          name: person.name,
          role: "owner",
          ownerEmail: person.email,
        },
      };
    },
  };
});
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

/** The documents clients publish at their client_id, by address. */
const documents = vi.hoisted(() => new Map<string, string>());
/** The addresses the server went to fetch a client's document from. */
const fetched = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/oauth-fetch", async (original) => {
  const real = await original<typeof import("./oauth-fetch")>();
  return {
    ...real,
    fetchClientDocument: async (url: string) => {
      fetched.push(url);
      const body = documents.get(url);
      if (body === undefined)
        throw new real.ClientDocumentError(
          "The client's document answered 404.",
        );
      return { body, maxAge: 300 };
    },
  };
});

const { decideOAuth } = await import("@/app/(auth)/oauth/authorize/actions");
const { default: AuthorizePage } =
  await import("@/app/(auth)/oauth/authorize/page");
const { revokeGrant } =
  await import("@/app/app/account/connected-apps/actions");
const registerRoute = await import("@/app/oauth/register/route");
const tokenRoute = await import("@/app/oauth/token/route");
const revokeRoute = await import("@/app/oauth/revoke/route");
const asMetadata =
  await import("@/app/.well-known/oauth-authorization-server/route");
const prMetadata =
  await import("@/app/.well-known/oauth-protected-resource/[[...path]]/route");
const mcpRoute = await import("@/app/api/v1/mcp/route");
const mcpRead = await import("@/app/api/v1/mcp/read/route");
const mcpApp = await import("@/app/api/v1/mcp/apps/[app]/route");
const meRoute = await import("@/app/api/v1/me/route");
const keysRoute = await import("@/app/api/v1/keys/route");
const { default: ConnectedAppsPage } =
  await import("@/app/app/account/connected-apps/page");
const { default: ApiKeysPage } = await import("@/app/app/account/keys/page");
const appsRoute = await import("@/app/api/v1/apps/route");
const deploysRoute = await import("@/app/api/v1/pages/[pageId]/deploys/route");
const {
  ACCESS_MS,
  CODE_MS,
  MAX_IDLE_CLIENTS,
  REFRESH_MS,
  authenticate,
  grantsOf,
  pruneOAuth,
  tokenRequest,
} = await (async () => ({
  ...(await import("./oauth")),
  authenticate: (await import("./api")).authenticate,
}))();

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
let db: ReturnType<typeof openDb>["db"];

/** Each request comes from its own address, so the per-visitor limits stay out of the way. */
let visitor = 0;
const from = () => ({
  "x-forwarded-for": `203.0.113.${(visitor++ % 250) + 1}`,
});

const CALLBACK = "http://127.0.0.1/callback";

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", ISS);
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  db.insert(user)
    .values([
      { id: "u2", name: "Member", email: "member@example.com" },
      { id: "u3", name: "Other", email: "other@example.com" },
    ])
    .run();
  for (const [id, name] of [
    ["u1", "Owner"],
    ["u2", "Member"],
    ["u3", "Other"],
  ])
    ensureOwnTeam(db, { id, name });
  db.insert(member)
    .values({
      id: "m-u2",
      organizationId: "u1",
      userId: "u2",
      role: "member",
      createdAt: new Date(),
    })
    .run();
  db.insert(app)
    .values([
      {
        id: "ap1",
        teamId: "u1",
        num: 1,
        name: "Web",
        slug: "web",
        pageId: "p1",
        createdAt: Date.now(),
      },
      {
        id: "ap2",
        teamId: "u1",
        num: 2,
        name: "Worker",
        slug: "worker",
        pageId: "p1",
        createdAt: Date.now(),
      },
    ])
    .run();
  db.insert(appNum)
    .values([
      { num: 1, appId: "ap1" },
      { num: 2, appId: "ap2" },
    ])
    .run();
  state.person = "u1";
  documents.clear();
  fetched.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// Helpers: what a client does.

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.append(k, v);
  return data;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

async function register(
  body: Record<string, unknown> = {
    client_name: "Agent",
    redirect_uris: [CALLBACK],
  },
) {
  const res = await registerRoute.POST(
    new Request(`${ISS}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json", ...from() },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: await res.json() };
}

/** The authorization request a client sends the person to. */
function authorizeQuery(
  clientId: string,
  challenge: string,
  over: Record<string, string | null> = {},
): string {
  const all: Record<string, string | null> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://127.0.0.1:43210/callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-1",
    scope: "read write",
    resource: `${ISS}/api/v1/mcp`,
    ...over,
  };
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(all)) if (v !== null) params.set(k, v);
  return params.toString();
}

/** The person's answer on the consent page, and where it sends them. */
async function decide(
  query: string,
  choice: Record<string, string> = { teamId: "u1", scope: "read write" },
  decision = "allow",
): Promise<URL> {
  try {
    await decideOAuth(form({ request: query, decision, ...choice }));
  } catch (err) {
    // Back to the client; a redirect to one of our own pages is thrown on.
    const sent = /^redirect:(https?:.*)$/.exec((err as Error).message);
    if (sent) return new URL(sent[1]);
    throw err;
  }
  throw new Error("The consent page sent nobody anywhere.");
}

async function token(
  fields: Record<string, string>,
  headers: Record<string, string> = {},
) {
  const res = await tokenRoute.POST(
    new Request(`${ISS}/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...from(),
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
    }),
  );
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, string>,
  };
}

async function revoke(fields: Record<string, string>) {
  const res = await revokeRoute.POST(
    new Request(`${ISS}/oauth/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...from(),
      },
      body: new URLSearchParams(fields).toString(),
    }),
  );
  return res.status;
}

/** Register, approve and redeem: a client holding tokens. */
async function connect(
  choice: Record<string, string> = { teamId: "u1", scope: "read write" },
  over: Record<string, string | null> = {},
) {
  const clientId = (await register()).body.client_id as string;
  const { verifier, challenge } = pkce();
  const back = await decide(authorizeQuery(clientId, challenge, over), choice);
  const code = back.searchParams.get("code");
  if (!code) throw new Error(`no code: ${back}`);
  const tokens = await token({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: over.redirect_uri ?? "http://127.0.0.1:43210/callback",
  });
  if (tokens.status !== 200)
    throw new Error(`token: ${JSON.stringify(tokens.body)}`);
  return {
    clientId,
    access: tokens.body.access_token,
    refresh: tokens.body.refresh_token,
  };
}

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
};

/** A 2026-07-28 MCP request to one of the keyed addresses. */
function mcp(
  path: string,
  credential: string | null,
  method: string,
  params: Record<string, unknown> = {},
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  if (credential) headers.authorization = `Bearer ${credential}`;
  return new Request(`${ISS}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: META },
    }),
  });
}

async function toolNames(res: Response): Promise<string[]> {
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result: { tools: Array<{ name: string }> };
  };
  return body.result.tools.map((t) => t.name);
}

async function callTool(
  credential: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const res = await mcpRoute.POST(
    mcp("/api/v1/mcp", credential, "tools/call", { name, arguments: args }),
  );
  const body = (await res.json()) as {
    result?: { isError?: boolean; content: Array<{ text: string }> };
    error?: { message: string };
  };
  if (!body.result) return { error: true, text: body.error?.message ?? "" };
  return {
    error: body.result.isError === true,
    text: body.result.content.map((c) => c.text).join(""),
  };
}

function rest(
  path: string,
  credential: string | null,
  init: RequestInit = {},
): Request {
  return new Request(`${ISS}/api/v1/${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(credential ? { authorization: `Bearer ${credential}` } : {}),
    },
  });
}

function deploy(credential: string, version = "1.0.0") {
  return deploysRoute.POST(
    rest("pages/p1/deploys", credential, {
      method: "POST",
      body: JSON.stringify({ version }),
    }),
    { params: Promise.resolve({ pageId: "p1" }) },
  );
}

function audits(action: string) {
  return db
    .select()
    .from(auditEvent)
    .where(eq(auditEvent.action, action))
    .all();
}

// ---------------------------------------------------------------------------

describe("OAuth discovery", () => {
  it("publishes the authorization server's metadata", async () => {
    const res = asMetadata.GET();
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toMatchObject({
      issuer: ISS,
      authorization_endpoint: `${ISS}/oauth/authorize`,
      token_endpoint: `${ISS}/oauth/token`,
      registration_endpoint: `${ISS}/oauth/register`,
      revocation_endpoint: `${ISS}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
      scopes_supported: ["read", "write"],
    });
  });

  it("publishes each protected resource's metadata, at its own path", async () => {
    const get = async (path: string[] | undefined) =>
      prMetadata.GET(
        new Request(`${ISS}/.well-known/oauth-protected-resource`),
        {
          params: Promise.resolve({ path }),
        },
      );
    for (const [path, resource] of [
      [["api", "v1", "mcp"], `${ISS}/api/v1/mcp`],
      [["api", "v1", "mcp", "read"], `${ISS}/api/v1/mcp/read`],
      [["api", "v1", "mcp", "apps", "web"], `${ISS}/api/v1/mcp/apps/web`],
      [["api", "v1"], `${ISS}/api/v1`],
      [undefined, ISS],
    ] as const) {
      const res = await get(path as string[] | undefined);
      expect(res.status, resource).toBe(200);
      expect(await res.json()).toMatchObject({
        resource,
        authorization_servers: [ISS],
        bearer_methods_supported: ["header"],
      });
    }
    expect((await get(["api", "v1", "pages"])).status).toBe(404);
  });

  it("answers a request without a credential with a 401, naming where to sign in", async () => {
    const cases: Array<[Promise<Response>, string, string]> = [
      [
        mcpRoute.POST(mcp("/api/v1/mcp", null, "tools/list")),
        "/api/v1/mcp",
        "read write",
      ],
      [
        mcpRead.POST(mcp("/api/v1/mcp/read", null, "tools/list")),
        "/api/v1/mcp/read",
        "read",
      ],
      [
        mcpApp.POST(mcp("/api/v1/mcp/apps/web", null, "tools/list"), {
          params: Promise.resolve({ app: "web" }),
        }),
        "/api/v1/mcp/apps/web",
        "read write",
      ],
      [meRoute.GET(rest("me", null)), "/api/v1", "read write"],
    ];
    for (const [answer, path, scope] of cases) {
      const res = await answer;
      expect(res.status, path).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(
        `Bearer resource_metadata="${ISS}/.well-known/oauth-protected-resource${path}", scope="${scope}"`,
      );
    }
    const bad = await mcpRoute.POST(
      mcp("/api/v1/mcp", "sat_not-a-real-token", "tools/list"),
    );
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toMatch(
      /^Bearer error="invalid_token", resource_metadata=".*\/api\/v1\/mcp", error_description=".+", scope="read write"$/,
    );
    // A key that is not one is refused the same way.
    const wrongKey = await mcpRoute.POST(
      mcp("/api/v1/mcp", "sk_not-a-real-key", "tools/list"),
    );
    expect(wrongKey.status).toBe(401);
    expect(wrongKey.headers.get("www-authenticate")).toContain(
      "resource_metadata",
    );
  });
});

describe("the OAuth flow, end to end", () => {
  it("registers, approves, redeems, calls the MCP and the API, refreshes and revokes", async () => {
    // A client registers (RFC 7591).
    const registered = await register({
      client_name: "Agent",
      redirect_uris: [CALLBACK],
      grant_types: ["authorization_code", "refresh_token"],
      application_type: "native",
    });
    expect(registered.status).toBe(201);
    const clientId = registered.body.client_id as string;

    // The signed-in owner approves read and write for their team.
    const { verifier, challenge } = pkce();
    const back = await decide(authorizeQuery(clientId, challenge));
    expect(back.origin + back.pathname).toBe("http://127.0.0.1:43210/callback");
    expect(back.searchParams.get("state")).toBe("st-1");
    expect(back.searchParams.get("iss")).toBe(ISS);
    const code = back.searchParams.get("code")!;
    expect(code).toBeTruthy();
    // Kept hashed.
    expect(db.select().from(oauthCode).all()[0].codeHash).not.toBe(code);

    // The code and its verifier get tokens.
    const tokens = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: "http://127.0.0.1:43210/callback",
      resource: `${ISS}/api/v1/mcp`,
    });
    expect(tokens.status).toBe(200);
    expect(tokens.headers.get("cache-control")).toBe("no-store");
    expect(tokens.body).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: "read write",
    });
    const { access_token: access, refresh_token: refresh } = tokens.body;
    expect(access).toMatch(/^sat_/);
    expect(refresh).toMatch(/^srt_/);
    expect(
      db
        .select({ hash: oauthToken.tokenHash })
        .from(oauthToken)
        .all()
        .some((t) => t.hash === access || t.hash === refresh),
    ).toBe(false);

    // The MCP, as the person: every tool, writing ones too.
    const names = await toolNames(
      await mcpRoute.POST(mcp("/api/v1/mcp", access, "tools/list")),
    );
    expect(names).toContain("list_pages");
    expect(names).toContain("create_monitor");
    const pages = await callTool(access, "list_pages");
    expect(pages.error).toBe(false);
    expect(pages.text).toContain("p1");

    // The token is for the MCP; the REST API is another address.
    expect((await deploy(access)).status).toBe(401);

    // The person, through the client, in the audit log.
    expect(audits("oauth.granted")).toEqual([
      expect.objectContaining({
        teamId: "u1",
        actorId: "u1",
        targetId: clientId,
        detail: "read and write",
      }),
    ]);

    // A refresh: a new pair, the old refresh token spent.
    const refreshed = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.refresh_token).not.toBe(refresh);
    const fresh = refreshed.body.access_token;
    expect(
      (await mcpRoute.POST(mcp("/api/v1/mcp", fresh, "tools/list"))).status,
    ).toBe(200);

    // Revoked (RFC 7009) with the refresh token: the grant and every token go.
    expect(
      await revoke({
        token: refreshed.body.refresh_token,
        token_type_hint: "refresh_token",
      }),
    ).toBe(200);
    for (const t of [access, fresh]) {
      const res = await mcpRoute.POST(mcp("/api/v1/mcp", t, "tools/list"));
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain(
        'error="invalid_token"',
      );
    }
    expect(db.select().from(oauthGrant).all()).toEqual([]);
    expect(audits("oauth.revoked")).toHaveLength(1);
    // An unknown token is answered the same.
    expect(await revoke({ token: "srt_unknown" })).toBe(200);
  });

  it("works through the whole API with a token for it, and says who it acts for", async () => {
    const { clientId, access } = await connect(
      { teamId: "u1", scope: "read write" },
      { resource: `${ISS}/api/v1` },
    );
    const me = await (await meRoute.GET(rest("me", access))).json();
    expect(me.oauth).toEqual({
      client: "Agent",
      clientId,
      person: "owner@example.com",
      teamId: "u1",
      scope: "read write",
      appId: null,
    });
    const res = await deploy(access, "2.0.0");
    expect(res.status).toBe(201);
    // Changes are the person's, through the client.
    expect(audits("deploy.marked").at(-1)).toMatchObject({
      actorId: "u1",
      actor: "owner@example.com via Agent",
    });
    // The MCP addresses are below the API.
    expect(
      (await mcpRoute.POST(mcp("/api/v1/mcp", access, "tools/list"))).status,
    ).toBe(200);
  });

  it("takes a client by its metadata document instead of a registration", async () => {
    const id = "https://agent.example/oauth/client.json";
    documents.set(
      id,
      JSON.stringify({
        client_id: id,
        client_name: "Document Agent",
        redirect_uris: [CALLBACK],
        token_endpoint_auth_method: "none",
      }),
    );
    const { verifier, challenge } = pkce();
    const back = await decide(authorizeQuery(id, challenge));
    const tokens = await token({
      grant_type: "authorization_code",
      client_id: id,
      code: back.searchParams.get("code")!,
      code_verifier: verifier,
      redirect_uri: "http://127.0.0.1:43210/callback",
    });
    expect(tokens.status).toBe(200);
    expect(grantsOf(db, "u1", Date.now())[0].client).toEqual({
      name: "Document Agent",
      host: "agent.example",
    });
  });

  it("holds a grant to one app when the person picks one", async () => {
    const { access } = await connect(
      { teamId: "u1", scope: "read", appId: "ap1" },
      { resource: `${ISS}/api/v1` },
    );
    const apps = await (await appsRoute.GET(rest("apps", access))).text();
    expect(apps).toContain("ap1");
    expect(apps).not.toContain("ap2");
    // No pages: those are the team's, not the app's.
    expect((await callTool(access, "list_pages")).text).not.toContain("p1");
    const at = (ref: string) =>
      mcpApp.POST(mcp(`/api/v1/mcp/apps/${ref}`, access, "tools/list"), {
        params: Promise.resolve({ app: ref }),
      });
    expect((await at("worker")).status).toBe(404);
    expect(await toolNames(await at("web"))).toContain("get_app_schema");
  });

  it("serves a token for an app's address by its slug or its id, and through a rename", async () => {
    const { clientId, access, refresh } = await connect(
      { teamId: "u1", scope: "read" },
      { resource: `${ISS}/api/v1/mcp/apps/web` },
    );
    // Kept with the app's id, not the segment it was asked with.
    expect(db.select().from(oauthGrant).get()?.resource).toBe(
      `${ISS}/api/v1/mcp/apps/ap1`,
    );
    const at = (ref: string, credential = access) =>
      mcpApp.POST(mcp(`/api/v1/mcp/apps/${ref}`, credential, "tools/list"), {
        params: Promise.resolve({ app: ref }),
      });
    expect((await at("web")).status).toBe(200);
    expect((await at("ap1")).status).toBe(200);
    // Not another app's address, nor the rest of the API.
    expect((await at("ap2")).status).toBe(401);
    expect((await at("worker")).status).toBe(401);
    expect(
      (await mcpRoute.POST(mcp("/api/v1/mcp", access, "tools/list"))).status,
    ).toBe(401);

    // A rename moves the slug, not the token.
    db.update(app).set({ slug: "site" }).where(eq(app.id, "ap1")).run();
    expect((await at("ap1")).status).toBe(200);
    expect((await at("site")).status).toBe(200);
    expect((await at("web")).status).not.toBe(200);

    // The refresh token may name the resource by either, and the new token holds.
    const renewed = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
      resource: `${ISS}/api/v1/mcp/apps/site`,
    });
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(200);
    expect((await at("ap1", renewed.body.access_token)).status).toBe(200);
    const other = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: renewed.body.refresh_token,
      resource: `${ISS}/api/v1/mcp/apps/worker`,
    });
    expect(other.body.error).toBe("invalid_target");

    // A grant made before, with the slug in it, works by either too.
    db.update(oauthGrant)
      .set({ resource: `${ISS}/api/v1/mcp/apps/site` })
      .run();
    expect((await at("ap1", renewed.body.access_token)).status).toBe(200);
    expect((await at("site", renewed.body.access_token)).status).toBe(200);
  });
});

describe("OAuth refusals", () => {
  async function codeFor(
    choice?: Record<string, string>,
    over: Record<string, string | null> = {},
  ) {
    const clientId = (await register()).body.client_id as string;
    const { verifier, challenge } = pkce();
    const back = await decide(
      authorizeQuery(clientId, challenge, over),
      choice,
    );
    return { clientId, verifier, code: back.searchParams.get("code")! };
  }

  const redeem = (
    c: { clientId: string; verifier: string; code: string },
    over: Record<string, string | null> = {},
  ) => {
    const fields: Record<string, string | null> = {
      grant_type: "authorization_code",
      client_id: c.clientId,
      code: c.code,
      code_verifier: c.verifier,
      redirect_uri: "http://127.0.0.1:43210/callback",
      ...over,
    };
    return token(
      Object.fromEntries(
        Object.entries(fields).filter(
          (e): e is [string, string] => e[1] !== null,
        ),
      ),
    );
  };

  it("refuses the wrong PKCE verifier, and the code is spent", async () => {
    const c = await codeFor();
    const wrong = await redeem(c, { code_verifier: pkce().verifier });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe("invalid_grant");
    expect((await redeem(c)).body.error).toBe("invalid_grant");
    // No verifier at all.
    const c2 = await codeFor();
    expect((await redeem(c2, { code_verifier: null })).body.error).toBe(
      "invalid_request",
    );
  });

  it("refuses a code used twice, and takes back what the first use got", async () => {
    const c = await codeFor();
    const first = await redeem(c);
    expect(first.status).toBe(200);
    const again = await redeem(c);
    expect(again.body.error).toBe("invalid_grant");
    expect(
      (
        await mcpRoute.POST(
          mcp("/api/v1/mcp", first.body.access_token, "tools/list"),
        )
      ).status,
    ).toBe(401);
  });

  it("refuses a redirect URI that is not the one the code went to", async () => {
    const c = await codeFor();
    expect(
      (await redeem(c, { redirect_uri: "http://127.0.0.1:9/callback" })).body
        .error,
    ).toBe("invalid_grant");
    // OAuth 2.1 leaves it out of the token request: PKCE binds the code.
    const c2 = await codeFor();
    expect(
      (await redeem(c2, { redirect_uri: null })).body.access_token,
    ).toMatch(/^sat_/);
    // An address the client never registered gets no code at all.
    const clientId = (await register()).body.client_id as string;
    await expect(
      decide(
        authorizeQuery(clientId, pkce().challenge, {
          redirect_uri: "https://evil.example/callback",
        }),
      ),
    ).rejects.toThrow(/^redirect:\/oauth\/authorize\?/);
    expect(db.select().from(oauthCode).all()).toHaveLength(2);
  });

  it("refuses another client's code", async () => {
    const c = await codeFor();
    const other = (await register()).body.client_id as string;
    expect((await redeem(c, { client_id: other })).body.error).toBe(
      "invalid_grant",
    );
  });

  it("refuses an expired code, and an expired access token", async () => {
    const c = await codeFor();
    const late = Date.now() + CODE_MS + 1;
    const params = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: c.clientId,
      code: c.code,
      code_verifier: c.verifier,
      redirect_uri: "http://127.0.0.1:43210/callback",
    });
    expect(() => tokenRequest(db, params, null, late)).toThrow(
      "That code has expired.",
    );
    const { access } = await connect();
    const request = mcp("/api/v1/mcp", access, "tools/list");
    expect(authenticate(request).oauth?.personId).toBe("u1");
    expect(() => authenticate(request, Date.now() + ACCESS_MS + 1)).toThrow(
      /not valid or has expired/,
    );
  });

  it("refuses a revoked access token, while the refresh token goes on", async () => {
    const { clientId, access, refresh } = await connect();
    expect(await revoke({ token: access })).toBe(200);
    expect(
      (await mcpRoute.POST(mcp("/api/v1/mcp", access, "tools/list"))).status,
    ).toBe(401);
    const next = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
    });
    expect(next.status).toBe(200);
  });

  it("takes the grant back when a spent refresh token comes again", async () => {
    const { clientId, refresh } = await connect();
    const next = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
    });
    expect(next.status).toBe(200);
    const replay = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
    });
    expect(replay.body.error).toBe("invalid_grant");
    expect(
      (
        await mcpRoute.POST(
          mcp("/api/v1/mcp", next.body.access_token, "tools/list"),
        )
      ).status,
    ).toBe(401);
    // Another client cannot use it either.
    const { refresh: mine } = await connect();
    const other = (await register()).body.client_id as string;
    expect(
      (
        await token({
          grant_type: "refresh_token",
          client_id: other,
          refresh_token: mine,
        })
      ).body.error,
    ).toBe("invalid_grant");
    // An expired refresh token.
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: (await connect()).refresh,
    });
    expect(() =>
      tokenRequest(db, params, null, Date.now() + REFRESH_MS + 1),
    ).toThrow(/not valid|expired/);
  });

  it("gives write only to those who manage the team", async () => {
    state.person = "u2";
    // A member cannot grant write, only read.
    await expect(
      connect({ teamId: "u1", scope: "read write" }),
    ).rejects.toThrow("notFound");
    const reader = await connect(
      { teamId: "u1", scope: "read" },
      { resource: `${ISS}/api/v1` },
    );
    const refused = await deploy(reader.access);
    expect(refused.status).toBe(403);
    // A token granted for reading may ask again for more (RFC 6750).
    expect(refused.headers.get("www-authenticate")).toContain(
      'error="insufficient_scope"',
    );
    // The holder has connected, so this names the metadata while closed too.
    expect(refused.headers.get("www-authenticate")).toContain(
      "resource_metadata=",
    );
    // The MCP lists it no tool that writes.
    expect(
      await toolNames(
        await mcpRoute.POST(mcp("/api/v1/mcp", reader.access, "tools/list")),
      ),
    ).not.toContain("create_monitor");
    const write = await callTool(reader.access, "create_monitor", {
      pageId: "p1",
      type: "http",
      url: "https://www.example.org",
    });
    expect(write.error).toBe(true);
    expect(write.text).toBe("This key can only read.");

    // An admin grants write; once demoted, the token only reads.
    db.update(member).set({ role: "admin" }).where(eq(member.id, "m-u2")).run();
    const writer = await connect(
      { teamId: "u1", scope: "read write" },
      { resource: `${ISS}/api/v1` },
    );
    expect((await deploy(writer.access, "3.0.0")).status).toBe(201);
    db.update(member)
      .set({ role: "member" })
      .where(eq(member.id, "m-u2"))
      .run();
    const demoted = await deploy(writer.access, "3.0.1");
    expect(demoted.status).toBe(403);
    expect(demoted.headers.get("www-authenticate")).toBeNull();
  });

  it("refuses a team the person is not on, and stops when they leave it", async () => {
    state.person = "u2";
    await expect(connect({ teamId: "u3", scope: "read" })).rejects.toThrow(
      "notFound",
    );
    // An app of another team.
    await expect(
      connect({ teamId: "u2", scope: "read", appId: "ap1" }),
    ).rejects.toThrow("notFound");
    const { clientId, access, refresh } = await connect({
      teamId: "u1",
      scope: "read",
    });
    db.delete(member).where(eq(member.id, "m-u2")).run();
    expect(
      (await mcpRoute.POST(mcp("/api/v1/mcp", access, "tools/list"))).status,
    ).toBe(401);
    expect(
      (
        await token({
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: refresh,
        })
      ).body.error,
    ).toBe("invalid_grant");
  });

  it("lets anyone approve for their own team, and takes a no", async () => {
    state.person = "u3";
    const clientId = (await register()).body.client_id as string;
    const query = authorizeQuery(clientId, pkce().challenge);
    const back = await decide(query, { teamId: "u3", scope: "read" });
    expect(back.searchParams.get("error")).toBe(null);
    expect(back.searchParams.get("state")).toBe("st-1");
    expect(back.searchParams.get("iss")).toBe(ISS);
    expect(db.select().from(oauthCode).all()).toHaveLength(1);

    state.person = "u1";
    const denied = await decide(
      authorizeQuery(clientId, pkce().challenge),
      { teamId: "u1", scope: "read write" },
      "deny",
    );
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect(denied.searchParams.get("state")).toBe("st-1");
    expect(denied.searchParams.get("iss")).toBe(ISS);
    expect(denied.searchParams.has("code")).toBe(false);
    expect(db.select().from(oauthCode).all()).toHaveLength(1);
  });

  it("says on the consent page why a client's document cannot be read", async () => {
    const unknown = "https://agent.example/client.json";
    const html = renderToStaticMarkup(
      (await AuthorizePage({
        params: Promise.resolve({}),
        searchParams: Promise.resolve(
          Object.fromEntries(
            new URLSearchParams(authorizeQuery(unknown, pkce().challenge)),
          ),
        ),
      } as never)) as ReactElement,
    );
    expect(html).toContain("answered 404");
    expect(html).not.toContain("Allow");
    expect(fetched).toEqual([unknown]);
    expect(db.select().from(oauthClient).all()).toEqual([]);
  });

  it("holds a token to the address it was issued for", async () => {
    const { clientId, access } = await connect(
      { teamId: "u1", scope: "read write" },
      { resource: `${ISS}/api/v1/mcp/read` },
    );
    const all = await mcpRoute.POST(mcp("/api/v1/mcp", access, "tools/list"));
    expect(all.status).toBe(401);
    expect(all.headers.get("www-authenticate")).toContain("another address");
    const names = await toolNames(
      await mcpRead.POST(mcp("/api/v1/mcp/read", access, "tools/list")),
    );
    expect(names).toContain("list_pages");
    expect(names).not.toContain("create_monitor");
    // A token request cannot widen what was approved.
    const { verifier, challenge } = pkce();
    const back = await decide(
      authorizeQuery(clientId, challenge, {
        resource: `${ISS}/api/v1/mcp/read`,
      }),
    );
    const wider = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code: back.searchParams.get("code")!,
      code_verifier: verifier,
      redirect_uri: "http://127.0.0.1:43210/callback",
      resource: `${ISS}/api/v1`,
    });
    expect(wider.body.error).toBe("invalid_target");
    // A resource that is not ours is sent back to the client.
    const elsewhere = await decide(
      authorizeQuery(clientId, challenge, {
        resource: "https://other.example/mcp",
      }),
    );
    expect(elsewhere.searchParams.get("error")).toBe("invalid_target");
  });

  it("refuses an unknown client and an unknown grant type", async () => {
    const unknown = await token({
      grant_type: "authorization_code",
      client_id: "cl_nobody",
      code: "x",
      code_verifier: pkce().verifier,
    });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error).toBe("invalid_client");
    const clientId = (await register()).body.client_id as string;
    const password = await token({
      grant_type: "password",
      client_id: clientId,
    });
    expect(password.body.error).toBe("unsupported_grant_type");
    // A client may send its id in HTTP Basic, with no secret.
    const basic = await token(
      { grant_type: "password" },
      {
        authorization: `Basic ${Buffer.from(`${clientId}:`).toString("base64")}`,
      },
    );
    expect(basic.body.error).toBe("unsupported_grant_type");
  });

  it("refuses a registration it cannot serve", async () => {
    const bad = await register({ redirect_uris: ["http://example.com/cb"] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("invalid_redirect_uri");
    const notJson = await registerRoute.POST(
      new Request(`${ISS}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json", ...from() },
        body: "{",
      }),
    );
    expect((await notJson.json()).error).toBe("invalid_client_metadata");
  });
});

describe("Connected apps", () => {
  it("lists the person's grants and revokes one, with the audit log told", async () => {
    const { access } = await connect(
      { teamId: "u1", scope: "read", appId: "ap1" },
      { resource: `${ISS}/api/v1` },
    );
    // Used once: last used is stamped.
    await appsRoute.GET(rest("apps", access));
    const [grant] = grantsOf(db, "u1", Date.now());
    expect(grant).toMatchObject({
      client: { name: "Agent", host: null },
      teamId: "u1",
      scope: "read",
      appId: "ap1",
      appName: "Web",
    });
    expect(grant.lastUsedAt).not.toBeNull();
    // Nobody else's.
    expect(grantsOf(db, "u2", Date.now())).toEqual([]);
    state.person = "u2";
    await revokeGrant(form({ grantId: grant.id }));
    expect(grantsOf(db, "u1", Date.now())).toHaveLength(1);
    state.person = "u1";
    await revokeGrant(form({ grantId: grant.id }));
    expect(grantsOf(db, "u1", Date.now())).toEqual([]);
    expect((await appsRoute.GET(rest("apps", access))).status).toBe(401);
    expect(audits("oauth.revoked")).toEqual([
      expect.objectContaining({
        teamId: "u1",
        actorId: "u1",
        targetLabel: "Agent",
      }),
    ]);
  });

  it("tidies codes, tokens and grants past their time, and clients nobody used", async () => {
    await connect();
    const unused = (await register()).body.client_id as string;
    const now = Date.now();
    // An hour on: the code and the access token are gone, the grant stays.
    pruneOAuth(db, now + ACCESS_MS + CODE_MS + 1);
    expect(db.select().from(oauthCode).all()).toEqual([]);
    expect(
      db
        .select()
        .from(oauthToken)
        .all()
        .map((t) => t.kind),
    ).toEqual(["refresh"]);
    expect(db.select().from(oauthGrant).all()).toHaveLength(1);
    // Past the refresh token: everything, and the unused registration.
    pruneOAuth(db, now + REFRESH_MS + 31 * 24 * 60 * 60_000);
    expect(db.select().from(oauthGrant).all()).toEqual([]);
    expect(
      db
        .select({ id: oauthClient.id })
        .from(oauthClient)
        .all()
        .map((c) => c.id),
    ).not.toContain(unused);
  });

  it("drops a registration nobody approved after two days, and keeps one that was used for a month", async () => {
    const DAY = 24 * 60 * 60_000;
    const now = Date.now();
    const ids = async () =>
      new Set(
        db
          .select({ id: oauthClient.id })
          .from(oauthClient)
          .all()
          .map((c) => c.id),
      );
    const fresh = (await register()).body.client_id as string;
    const stale = (await register()).body.client_id as string;
    const used = await connect();
    // A person revokes the connection: the client has no grant now.
    db.delete(oauthGrant).run();
    expect(db.select().from(oauthGrant).all()).toEqual([]);

    // A day on: nothing goes yet.
    pruneOAuth(db, now + DAY);
    expect(await ids()).toEqual(new Set([fresh, stale, used.clientId]));
    // Three days on: the two nobody approved go, the used one stays.
    pruneOAuth(db, now + 3 * DAY);
    expect(await ids()).toEqual(new Set([used.clientId]));
    // A month after its last grant, it goes too.
    pruneOAuth(db, now + 29 * DAY);
    expect(await ids()).toEqual(new Set([used.clientId]));
    pruneOAuth(db, now + 32 * DAY);
    expect(await ids()).toEqual(new Set());
  });

  it("keeps a registration while a grant holds it, however old", async () => {
    const DAY = 24 * 60 * 60_000;
    const { clientId } = await connect();
    db.update(oauthClient)
      .set({ createdAt: Date.now() - 90 * DAY, expiresAt: null })
      .where(eq(oauthClient.id, clientId))
      .run();
    pruneOAuth(db, Date.now());
    expect(
      db.select().from(oauthClient).where(eq(oauthClient.id, clientId)).all(),
    ).toHaveLength(1);
  });
});

describe("API keys made through a connection", () => {
  const connectForKeys = (person = "u1") => {
    state.person = person;
    return connect(
      { teamId: "u1", scope: "read write" },
      { resource: `${ISS}/api/v1` },
    );
  };

  /** A key the connection's access token makes. */
  async function mint(access: string, name = "From the app") {
    const res = await keysRoute.POST(
      rest("keys", access, { method: "POST", body: JSON.stringify({ name }) }),
    );
    expect(res.status, name).toBe(201);
    return (await res.json()) as {
      key: { id: string; madeBy: string | null };
      secret: string;
    };
  }

  /** A key made in the dashboard: no connection behind it. */
  function dashboardKey() {
    const made = createApiKey(
      db,
      { userId: "u1", name: "Dashboard", access: "write", pageId: null },
      Date.now(),
    );
    if ("error" in made) throw new Error(made.error);
    return made;
  }

  const names = () =>
    db
      .select({ name: apiKey.name })
      .from(apiKey)
      .all()
      .map((k) => k.name)
      .sort();
  const works = (secret: string) => findApiKey(secret, db) != null;

  /** Every confirmation text the page hands its menus. */
  function confirms(node: unknown, seen = new Set<unknown>()): string[] {
    if (node === null || typeof node !== "object" || seen.has(node)) return [];
    seen.add(node);
    return Object.entries(node).flatMap(([k, v]) =>
      k === "confirm" && typeof v === "string"
        ? [v]
        : k.startsWith("_") || k === "type"
          ? []
          : confirms(v, seen),
    );
  }

  it("names the app that made it, ties it to the grant, and counts them for the person", async () => {
    const { access } = await connectForKeys();
    const mine = await mint(access, "First");
    await mint(access, "Second");
    dashboardKey();
    expect(mine.key.madeBy).toBe("Agent");
    const grant = db.select().from(oauthGrant).get()!;
    expect(
      db.select().from(apiKey).where(eq(apiKey.id, mine.key.id)).get(),
    ).toMatchObject({ oauthGrantId: grant.id, oauthApp: "Agent" });
    // The API's list says which app, and nothing for the dashboard's key.
    const list = (await (await keysRoute.GET(rest("keys", access))).json()) as {
      keys: Array<{ name: string; madeBy: string | null }>;
    };
    expect(
      Object.fromEntries(list.keys.map((k) => [k.name, k.madeBy])),
    ).toEqual({ First: "Agent", Second: "Agent", Dashboard: null });
    // Connected apps counts them, and the disconnect confirmation says so.
    expect(grantsOf(db, "u1", Date.now())[0].keys).toBe(2);
    expect(confirms(await ConnectedAppsPage())).toEqual([
      "Revoke Agent? It stops working, and the 2 API keys it made are deleted.",
    ]);
    // The keys page shows the app by the key it made.
    const html = renderToStaticMarkup((await ApiKeysPage()) as ReactElement);
    expect(html).toContain("Made by Agent");
    expect(html.match(/Made by/g)).toHaveLength(2);
  });

  it("says nothing about keys when the app made none, and one by itself when it made one", async () => {
    const { access } = await connectForKeys();
    expect(confirms(await ConnectedAppsPage())).toEqual([
      "Revoke Agent? It stops working.",
    ]);
    await mint(access);
    expect(confirms(await ConnectedAppsPage())).toEqual([
      "Revoke Agent? It stops working, and the API key it made is deleted.",
    ]);
  });

  it("goes with the grant when the refresh token is revoked, and not when only the access token is", async () => {
    const { access, refresh } = await connectForKeys();
    const made = await mint(access);
    const kept = dashboardKey();
    expect(await revoke({ token: access })).toBe(200);
    expect(works(made.secret)).toBe(true);
    expect(await revoke({ token: refresh })).toBe(200);
    expect(works(made.secret)).toBe(false);
    expect(works(kept.secret)).toBe(true);
    expect(names()).toEqual(["Dashboard"]);
    // The log says which key went with the app, as the person's own log does.
    expect(audits("api-key.revoked")).toEqual([
      expect.objectContaining({
        teamId: "u1",
        targetId: made.key.id,
        detail: "made by Agent",
      }),
    ]);
  });

  it("goes with the grant when the person disconnects the app in Connected apps", async () => {
    const { access } = await connectForKeys();
    const one = await mint(access, "One");
    const two = await mint(access, "Two");
    const kept = dashboardKey();
    const grant = db.select().from(oauthGrant).get()!;
    // Not another person's to revoke.
    state.person = "u2";
    await revokeGrant(form({ grantId: grant.id }));
    expect(names()).toEqual(["Dashboard", "One", "Two"]);
    state.person = "u1";
    await revokeGrant(form({ grantId: grant.id }));
    expect(works(one.secret) || works(two.secret)).toBe(false);
    expect(works(kept.secret)).toBe(true);
    expect(names()).toEqual(["Dashboard"]);
    expect(audits("api-key.revoked").map((e) => e.targetId)).toEqual(
      expect.arrayContaining([one.key.id, two.key.id]),
    );
    expect(audits("api-key.revoked")).toHaveLength(2);
  });

  it("goes with the grant when a spent refresh token comes again", async () => {
    const { clientId, access, refresh } = await connectForKeys();
    const made = await mint(access);
    const kept = dashboardKey();
    const next = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
    });
    expect(next.status).toBe(200);
    // A refresh keeps the grant, and the key with it.
    expect(works(made.secret)).toBe(true);
    const replay = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
    });
    expect(replay.body.error).toBe("invalid_grant");
    expect(works(made.secret)).toBe(false);
    expect(works(kept.secret)).toBe(true);
  });

  it("goes with the grant when the person is off the team at the next refresh", async () => {
    db.update(member).set({ role: "admin" }).where(eq(member.id, "m-u2")).run();
    const { clientId, access, refresh } = await connectForKeys("u2");
    const made = await mint(access);
    // Taken off the team behind the grant's back.
    db.delete(member).where(eq(member.id, "m-u2")).run();
    const gone = await token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
    });
    expect(gone.body.error).toBe("invalid_grant");
    expect(db.select().from(oauthGrant).all()).toEqual([]);
    expect(works(made.secret)).toBe(false);
  });

  /** The key as the table holds it, and as the keys list and page show it. */
  async function afterwards(made: { key: { id: string }; secret: string }) {
    expect(
      db
        .select({ g: apiKey.oauthGrantId, app: apiKey.oauthApp })
        .from(apiKey)
        .where(eq(apiKey.id, made.key.id))
        .get(),
    ).toEqual({ g: null, app: "Agent" });
    expect(works(made.secret)).toBe(true);
    const list = (await (
      await keysRoute.GET(rest("keys", made.secret))
    ).json()) as {
      keys: Array<{ id: string; madeBy: string | null }>;
    };
    expect(list.keys.find((k) => k.id === made.key.id)?.madeBy).toBe("Agent");
    const html = renderToStaticMarkup((await ApiKeysPage()) as ReactElement);
    expect(html).toContain("Made by Agent");
  }

  it("keeps working when the grant runs out and the daily tidy takes it", async () => {
    const { access } = await connectForKeys();
    const made = await mint(access);
    const kept = dashboardKey();
    const grant = db.select().from(oauthGrant).get()!;
    // Past the grant's end, before and after the tidy: still good.
    expect(findApiKey(made.secret, db)).toBeTruthy();
    expect(names()).toEqual(["Dashboard", "From the app"]);
    pruneOAuth(db, grant.expiresAt + 1);
    expect(db.select().from(oauthGrant).all()).toEqual([]);
    expect(names()).toEqual(["Dashboard", "From the app"]);
    await afterwards(made);
    expect(works(kept.secret)).toBe(true);
    // Nothing is left to disconnect, so nothing is counted for it.
    expect(grantsOf(db, "u1", Date.now())).toEqual([]);
  });

  it("keeps working when the client is removed, which takes its grants", async () => {
    const { clientId, access } = await connectForKeys();
    const made = await mint(access);
    const kept = dashboardKey();
    db.delete(oauthClient).where(eq(oauthClient.id, clientId)).run();
    expect(db.select().from(oauthGrant).all()).toEqual([]);
    await afterwards(made);
    expect(works(kept.secret)).toBe(true);
  });
});

describe("registration limits", () => {
  const one = { "x-forwarded-for": "198.51.100.9" };
  const post = (body: unknown) =>
    registerRoute.POST(
      new Request(`${ISS}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json", ...one },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );

  it("counts only the registrations it accepts", async () => {
    // Refused ones, far more than ten, take nothing from the allowance.
    for (let i = 0; i < 15; i++) {
      expect((await post({ redirect_uris: [] })).status).toBe(400);
      expect((await post({ redirect_uris: ["not a uri"] })).status).toBe(400);
      expect((await post("{")).status).toBe(400);
    }
    for (let i = 0; i < 10; i++)
      expect((await post({ redirect_uris: [CALLBACK] })).status, `${i}`).toBe(
        201,
      );
    const over = await post({ redirect_uris: [CALLBACK] });
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("refuses past the cap on registrations nobody approved, until the stale ones go", async () => {
    const DAY = 24 * 60 * 60_000;
    const now = Date.now();
    const rows = Array.from({ length: MAX_IDLE_CLIENTS }, (_, i) => ({
      id: `cl_filler${i}`,
      kind: "registered" as const,
      name: null,
      uri: null,
      redirectUris: JSON.stringify([CALLBACK]),
      applicationType: "native" as const,
      createdAt: now,
      fetchedAt: null,
      expiresAt: null,
    }));
    for (let i = 0; i < rows.length; i += 500)
      db.insert(oauthClient)
        .values(rows.slice(i, i + 500))
        .run();
    const full = await register();
    expect(full.status).toBe(429);
    expect(full.body.error).toBe("temporarily_unavailable");
    const count = () => db.select().from(oauthClient).all().length;
    expect(count()).toBe(MAX_IDLE_CLIENTS);
    // Some go stale: a new registration prunes them and gets in.
    db.update(oauthClient)
      .set({ createdAt: now - 3 * DAY })
      .where(eq(oauthClient.id, "cl_filler0"))
      .run();
    const room = await register();
    expect(room.status).toBe(201);
    expect(count()).toBe(MAX_IDLE_CLIENTS);
    expect(
      db
        .select()
        .from(oauthClient)
        .where(eq(oauthClient.id, "cl_filler0"))
        .all(),
    ).toEqual([]);
  });
});

// Last: these fill the endpoints' buckets for the rest of the window.
describe("OAuth rate limits", () => {
  it("limits registrations and token requests from one address", async () => {
    const one = { "x-forwarded-for": "198.51.100.7" };
    let status = 0;
    for (let i = 0; i < 12 && status !== 429; i++)
      status = (
        await registerRoute.POST(
          new Request(`${ISS}/oauth/register`, {
            method: "POST",
            headers: { "content-type": "application/json", ...one },
            body: JSON.stringify({ redirect_uris: [CALLBACK] }),
          }),
        )
      ).status;
    expect(status).toBe(429);
    let res: Response | null = null;
    for (let i = 0; i < 32 && res?.status !== 429; i++)
      res = await tokenRoute.POST(
        new Request(`${ISS}/oauth/token`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            ...one,
          },
          body: "grant_type=refresh_token&client_id=x&refresh_token=y",
        }),
      );
    expect(res?.status).toBe(429);
    expect(Number(res?.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await res!.json()).error).toBe("temporarily_unavailable");
  });
});
