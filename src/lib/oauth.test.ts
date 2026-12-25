import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { oauthClient, type OAuthClient } from "@/db/schema";
import {
  canonicalResource,
  challenge,
  describeClient,
  isDocumentClientId,
  OAuthError,
  protectedResourceFor,
  protectedResourceMetadata,
  readAuthorizeRequest,
  redirectMatches,
  redirectUriProblem,
  registerClient,
  requestedScope,
  resolveClient,
  resourceCovers,
} from "./oauth";
import {
  cacheSeconds,
  ClientDocumentError,
  fetchClientDocument,
} from "./oauth-fetch";
import { testDb } from "./test-db";

const ISS = "https://statoss.test";
const T = Date.UTC(2026, 9, 8, 12);

let db: ReturnType<typeof openDb>["db"];

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", ISS);
  db = testDb().db;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function client(over: Partial<OAuthClient> = {}): OAuthClient {
  return {
    id: "cl_test",
    kind: "registered",
    name: "Test",
    uri: null,
    redirectUris: JSON.stringify(["http://127.0.0.1/callback"]),
    applicationType: "native",
    createdAt: T,
    fetchedAt: null,
    expiresAt: null,
    ...over,
  };
}

describe("what the consent page shows for a client", () => {
  it("names a registered client's host only when its codes go there", () => {
    const uri = "https://bank.example/app";
    expect(describeClient(client({ uri }))).toEqual({
      name: "Test",
      host: null,
    });
    expect(describeClient(client({ uri, name: null })).name).toBe("An app");
    const own = JSON.stringify(["https://bank.example/callback"]);
    expect(describeClient(client({ uri, redirectUris: own })).host).toBe(
      "bank.example",
    );
  });
});

describe("resources", () => {
  it("takes our own addresses as resources, canonical, and nothing else", () => {
    expect(canonicalResource(`${ISS}/api/v1/mcp`)).toBe(`${ISS}/api/v1/mcp`);
    expect(canonicalResource("HTTPS://STATOSS.TEST/api/v1/mcp/")).toBe(
      `${ISS}/api/v1/mcp`,
    );
    expect(canonicalResource(`${ISS}/api/v1/mcp/read`)).toBe(
      `${ISS}/api/v1/mcp/read`,
    );
    expect(canonicalResource(`${ISS}/api/v1/mcp/apps/web`)).toBe(
      `${ISS}/api/v1/mcp/apps/web`,
    );
    expect(canonicalResource(`${ISS}/api/v1`)).toBe(`${ISS}/api/v1`);
    expect(canonicalResource(ISS)).toBe(ISS);
    for (const bad of [
      "https://evil.test/api/v1/mcp",
      `${ISS}/api/v1/mcp#x`,
      `${ISS}/api/v1/mcp?x=1`,
      `${ISS}/api/v1/pages`,
      `${ISS}/api/v1/mcp/apps/a/b`,
      "statoss.test/api/v1/mcp",
      "not a url",
    ])
      expect(canonicalResource(bad), bad).toBeNull();
  });

  it("covers the address a token is for and those below it", () => {
    expect(resourceCovers(`${ISS}/api/v1`, "/api/v1/pages")).toBe(true);
    expect(resourceCovers(ISS, "/api/v1/mcp/read")).toBe(true);
    expect(resourceCovers(`${ISS}/api/v1/mcp`, "/api/v1/mcp")).toBe(true);
    expect(resourceCovers(`${ISS}/api/v1/mcp`, "/api/v1/mcp/apps/web")).toBe(
      true,
    );
    expect(resourceCovers(`${ISS}/api/v1/mcp`, "/api/v1/pages")).toBe(false);
    expect(resourceCovers(`${ISS}/api/v1/mcp/read`, "/api/v1/mcp")).toBe(false);
    expect(
      resourceCovers(`${ISS}/api/v1/mcp/apps/web`, "/api/v1/mcp/apps/api"),
    ).toBe(false);
    expect(resourceCovers(`${ISS}/api/v1/mcp`, "/api/v1/mcpx")).toBe(false);
    expect(resourceCovers(`${ISS}/api/v1`, "/api/0/projects")).toBe(false);
  });

  it("names each address's metadata in its challenge", () => {
    expect(protectedResourceFor("/api/v1/mcp/apps/web")).toBe(
      "/api/v1/mcp/apps/web",
    );
    expect(protectedResourceFor("/api/v1/pages/p1")).toBe("/api/v1");
    expect(challenge("/api/v1/mcp")).toBe(
      `Bearer resource_metadata="${ISS}/.well-known/oauth-protected-resource/api/v1/mcp", scope="read write"`,
    );
    expect(challenge("/api/v1/mcp/read")).toContain('scope="read"');
    expect(
      challenge("/api/v1/mcp", {
        error: "invalid_token",
        description: 'It "expired"',
      }),
    ).toMatch(
      /^Bearer error="invalid_token", resource_metadata=".*", error_description="It 'expired'"/,
    );
  });

  it("describes each address, and no address it does not serve", () => {
    expect(protectedResourceMetadata("/api/v1/mcp/read")).toEqual({
      resource: `${ISS}/api/v1/mcp/read`,
      authorization_servers: [ISS],
      scopes_supported: ["read"],
      bearer_methods_supported: ["header"],
      resource_name: "StatOSS MCP",
      resource_documentation: `${ISS}/docs/api`,
    });
    expect(protectedResourceMetadata("")?.resource).toBe(ISS);
    expect(protectedResourceMetadata("/api/v1/pages")).toBeNull();
  });
});

describe("redirect URIs", () => {
  it("takes https and http on this computer, and nothing else", () => {
    for (const ok of [
      "https://claude.ai/api/mcp/auth_callback",
      "http://127.0.0.1:33418/callback",
      "http://localhost/callback",
      "http://[::1]:8080/cb",
    ])
      expect(redirectUriProblem(ok), ok).toBeNull();
    for (const bad of [
      "http://example.com/callback",
      "https://example.com/cb#frag",
      "cursor://anysphere/callback",
      "javascript:alert(1)",
      "/relative",
      "https://user:pw@example.com/cb",
      42,
    ])
      expect(redirectUriProblem(bad), String(bad)).not.toBeNull();
  });

  it("matches exactly, but a native client's loopback address on any port", () => {
    const native = client();
    expect(redirectMatches(native, "http://127.0.0.1/callback")).toBe(true);
    expect(redirectMatches(native, "http://127.0.0.1:51234/callback")).toBe(
      true,
    );
    expect(redirectMatches(native, "http://127.0.0.1:51234/other")).toBe(false);
    expect(redirectMatches(native, "http://localhost:51234/callback")).toBe(
      false,
    );
    expect(redirectMatches(native, "https://127.0.0.1/callback")).toBe(false);
    const web = client({
      applicationType: "web",
      redirectUris: JSON.stringify([
        "https://app.example/cb",
        "http://localhost:3000/cb",
      ]),
    });
    expect(redirectMatches(web, "https://app.example/cb")).toBe(true);
    expect(redirectMatches(web, "https://app.example/cb/")).toBe(false);
    expect(redirectMatches(web, "https://app.example/cb?x=1")).toBe(false);
    expect(redirectMatches(web, "http://localhost:3000/cb")).toBe(true);
    expect(redirectMatches(web, "http://localhost:3001/cb")).toBe(false);
  });
});

describe("registration", () => {
  it("registers a public client and says so", () => {
    const answer = registerClient(
      db,
      {
        redirect_uris: ["http://127.0.0.1/callback"],
        client_name: "Agent",
        token_endpoint_auth_method: "client_secret_basic",
      },
      T,
    );
    expect(answer).toMatchObject({
      client_name: "Agent",
      redirect_uris: ["http://127.0.0.1/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      // Every address on this computer: native, though it did not say.
      application_type: "native",
    });
    expect(answer.client_id).toMatch(/^cl_/);
    expect("client_secret" in answer).toBe(false);
  });

  it("keeps the application type a client gives", () => {
    expect(
      registerClient(
        db,
        {
          redirect_uris: ["http://127.0.0.1/callback"],
          application_type: "web",
        },
        T,
      ).application_type,
    ).toBe("web");
    expect(
      registerClient(db, { redirect_uris: ["https://a.example/cb"] }, T)
        .application_type,
    ).toBe("web");
  });

  it("refuses what it cannot serve", () => {
    const refusals: Array<[Record<string, unknown>, string]> = [
      [{}, "invalid_redirect_uri"],
      [{ redirect_uris: [] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["http://example.com/cb"] }, "invalid_redirect_uri"],
      [
        { redirect_uris: ["https://a.example/cb"], grant_types: ["implicit"] },
        "invalid_client_metadata",
      ],
      [
        {
          redirect_uris: ["https://a.example/cb"],
          response_types: ["token"],
        },
        "invalid_client_metadata",
      ],
      [
        {
          redirect_uris: ["https://a.example/cb"],
          application_type: "desktop",
        },
        "invalid_client_metadata",
      ],
    ];
    for (const [body, error] of refusals) {
      let thrown: unknown;
      try {
        registerClient(db, body, T);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, JSON.stringify(body)).toBeInstanceOf(OAuthError);
      expect((thrown as OAuthError).error).toBe(error);
    }
  });
});

describe("client ID metadata documents", () => {
  const URL_ID = "https://client.example/oauth/client.json";
  const doc = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      client_id: URL_ID,
      client_name: "Example Agent",
      redirect_uris: ["http://127.0.0.1/callback"],
      token_endpoint_auth_method: "none",
      ...over,
    });

  it("tells a document's address from a registered id", () => {
    expect(isDocumentClientId(URL_ID)).toBe(true);
    for (const bad of [
      "cl_abc",
      "http://client.example/c.json",
      "https://client.example/",
      "https://client.example",
      "https://client.example/a/../b.json",
      "https://client.example/c.json#x",
      "https://u:p@client.example/c.json",
    ])
      expect(isDocumentClientId(bad), bad).toBe(false);
  });

  it("reads a document once and keeps it while it is fresh", async () => {
    const fetchDoc = vi.fn(
      async (): Promise<{ body: string; maxAge: number | null }> => ({
        body: doc(),
        maxAge: 600,
      }),
    );
    const first = await resolveClient(db, URL_ID, T, fetchDoc);
    expect(first).toMatchObject({
      id: URL_ID,
      kind: "document",
      name: "Example Agent",
      applicationType: "native",
      expiresAt: T + 600_000,
    });
    await resolveClient(db, URL_ID, T + 60_000, fetchDoc);
    expect(fetchDoc).toHaveBeenCalledTimes(1);
    // Past its max-age it is read again, and a change is taken.
    fetchDoc.mockResolvedValueOnce({
      body: doc({ client_name: "Renamed" }),
      maxAge: null,
    });
    const again = await resolveClient(db, URL_ID, T + 601_000, fetchDoc);
    expect(fetchDoc).toHaveBeenCalledTimes(2);
    expect(again.name).toBe("Renamed");
    expect(again.expiresAt).toBe(T + 601_000 + 60 * 60_000);
    expect(
      db
        .select()
        .from(oauthClient)
        .all()
        .map((c) => c.name),
    ).toEqual(["Renamed"]);
  });

  it("keeps a no-store document a minute", async () => {
    const fetchDoc = vi.fn(async () => ({ body: doc(), maxAge: 0 }));
    await resolveClient(db, URL_ID, T, fetchDoc);
    await resolveClient(db, URL_ID, T + 59_000, fetchDoc);
    expect(fetchDoc).toHaveBeenCalledTimes(1);
    await resolveClient(db, URL_ID, T + 60_000, fetchDoc);
    expect(fetchDoc).toHaveBeenCalledTimes(2);
  });

  it("uses a kept copy past its time when the document does not load", async () => {
    await resolveClient(db, URL_ID, T, async () => ({
      body: doc(),
      maxAge: 0,
    }));
    const kept = await resolveClient(db, URL_ID, T + 120_000, async () => {
      throw new Error("down");
    });
    expect(kept.name).toBe("Example Agent");
  });

  it("reads a host's documents at most 60 times an hour, then uses what it kept", async () => {
    // A window of its own, far from the other cases'.
    const at = T + 100 * 24 * 60 * 60_000;
    const id = (n: number) => `https://many.example/c${n}.json`;
    const fetchDoc = vi.fn(async (url: string) => ({
      body: doc({ client_id: url }),
      maxAge: 0,
    }));
    for (let n = 0; n < 60; n++) await resolveClient(db, id(n), at, fetchDoc);
    expect(fetchDoc).toHaveBeenCalledTimes(60);
    await expect(resolveClient(db, id(60), at, fetchDoc)).rejects.toMatchObject(
      { error: "temporarily_unavailable" },
    );
    // A kept copy past its time is used rather than read again.
    const kept = await resolveClient(db, id(0), at + 120_000, fetchDoc);
    expect(kept.id).toBe(id(0));
    expect(fetchDoc).toHaveBeenCalledTimes(60);
    // Another host has its own count.
    await resolveClient(db, URL_ID, at, async () => ({
      body: doc(),
      maxAge: null,
    }));
  });

  it("refuses a document that does not hold up, and keeps none of it", async () => {
    const bodies = [
      "not json",
      "[]",
      doc({ client_id: "https://other.example/c.json" }),
      doc({ client_name: undefined }),
      doc({ redirect_uris: ["http://evil.example/cb"] }),
      doc({ token_endpoint_auth_method: "private_key_jwt" }),
      doc({ client_secret: "s" }),
    ];
    for (const body of bodies) {
      await expect(
        resolveClient(db, URL_ID, T, async () => ({ body, maxAge: null })),
        body,
      ).rejects.toBeInstanceOf(OAuthError);
    }
    await expect(
      resolveClient(db, URL_ID, T, async () => {
        throw new ClientDocumentError("The client_id is on a private network.");
      }),
    ).rejects.toThrow("private network");
    expect(db.select().from(oauthClient).all()).toEqual([]);
  });

  it("does not fetch for an id that is not a document's address", async () => {
    const fetchDoc = vi.fn();
    await expect(
      resolveClient(db, "cl_unknown", T, fetchDoc),
    ).rejects.toBeInstanceOf(OAuthError);
    expect(fetchDoc).not.toHaveBeenCalled();
  });

  it("fetches over https only, and never from a private address where those are refused", async () => {
    vi.stubEnv("ALLOW_PRIVATE_TARGETS", "0");
    await expect(
      fetchClientDocument("http://client.example/c.json"),
    ).rejects.toThrow("https");
    await expect(
      fetchClientDocument("https://localhost/c.json"),
    ).rejects.toThrow("private network");
    await expect(
      fetchClientDocument("https://10.0.0.1/c.json"),
    ).rejects.toThrow("private network");
    await expect(
      fetchClientDocument("https://169.254.169.254/latest"),
    ).rejects.toThrow("private network");
  });

  it("reads how long a document may be kept", () => {
    expect(cacheSeconds(undefined)).toBeNull();
    expect(cacheSeconds("public, max-age=300")).toBe(300);
    expect(cacheSeconds("no-store")).toBe(0);
    expect(cacheSeconds("private, no-cache")).toBe(0);
    expect(cacheSeconds("public")).toBeNull();
  });
});

describe("the authorization request", () => {
  const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

  function params(over: Record<string, string | null> = {}) {
    const p = new URLSearchParams();
    const all: Record<string, string | null> = {
      response_type: "code",
      client_id: "cl_test",
      redirect_uri: "http://127.0.0.1:5000/callback",
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      state: "st",
      scope: "read write",
      resource: `${ISS}/api/v1/mcp`,
      ...over,
    };
    for (const [k, v] of Object.entries(all)) if (v !== null) p.set(k, v);
    return p;
  }

  beforeEach(() => {
    db.insert(oauthClient).values(client()).run();
  });

  it("reads a good request", async () => {
    const out = await readAuthorizeRequest(db, params(), T);
    expect("request" in out && out.request).toMatchObject({
      redirectUri: "http://127.0.0.1:5000/callback",
      state: "st",
      scope: "read write",
      resource: `${ISS}/api/v1/mcp`,
    });
  });

  it("shows an error, sending nobody anywhere, for an unknown client or redirect URI", async () => {
    const cases: Array<Record<string, string | null>> = [
      { client_id: null },
      { client_id: "cl_nobody" },
      { redirect_uri: "https://evil.example/cb" },
      { redirect_uri: "http://127.0.0.1:5000/other" },
    ];
    for (const over of cases)
      expect(
        await readAuthorizeRequest(db, params(over), T),
        JSON.stringify(over),
      ).toHaveProperty("fatal");
  });

  it("sends anything else back to the client, with the state and the issuer", async () => {
    const cases: Array<[Record<string, string | null>, string]> = [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge: null }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: null }, "invalid_request"],
      [{ resource: "https://evil.example/mcp" }, "invalid_target"],
    ];
    for (const [over, error] of cases) {
      const out = await readAuthorizeRequest(db, params(over), T);
      expect(out, JSON.stringify(over)).toHaveProperty("redirect");
      const back = new URL((out as { redirect: string }).redirect);
      expect(back.origin + back.pathname).toBe(
        "http://127.0.0.1:5000/callback",
      );
      expect(back.searchParams.get("error")).toBe(error);
      expect(back.searchParams.get("state")).toBe("st");
      expect(back.searchParams.get("iss")).toBe(ISS);
    }
    const two = params();
    two.append("resource", `${ISS}/api/v1`);
    const out = await readAuthorizeRequest(db, two, T);
    expect(
      new URL((out as { redirect: string }).redirect).searchParams.get("error"),
    ).toBe("invalid_target");
  });

  it("takes the one registered redirect URI when none is named, and the whole API when no resource is", async () => {
    const out = await readAuthorizeRequest(
      db,
      params({ redirect_uri: null, resource: null }),
      T,
    );
    expect("request" in out && out.request).toMatchObject({
      redirectUri: "http://127.0.0.1/callback",
      resource: `${ISS}/api/v1`,
    });
  });

  it("reads the scope asked for: write implies read, nothing of ours is both", () => {
    expect(requestedScope("read")).toBe("read");
    expect(requestedScope("write")).toBe("read write");
    expect(requestedScope("read write offline_access")).toBe("read write");
    expect(requestedScope("openid")).toBe("read write");
    expect(requestedScope(null)).toBe("read write");
  });
});
