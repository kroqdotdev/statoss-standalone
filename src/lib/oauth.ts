import { setting } from "./settings";
import { createHash, randomBytes } from "node:crypto";
import {
  and,
  asc,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  or,
} from "drizzle-orm";
import type { Db } from "@/db";
import {
  apiKey,
  app,
  oauthClient,
  oauthCode,
  oauthGrant,
  oauthToken,
  user,
  type OAuthClient,
  type OAuthGrant,
  type OAuthScope,
} from "@/db/schema";
import { env } from "./env";
import { newId } from "./ids";
import {
  ClientDocumentError,
  fetchClientDocument,
  type FetchClientDocument,
} from "./oauth-fetch";
import { teamOf } from "./teams";

/*
 * StatOSS as its own OAuth 2.1 authorization server,
 * so an MCP client signs in as a person: the code flow with PKCE (S256
 * only), refresh tokens that turn over on each use, revocation, resource
 * indicators (RFC 8707) and the iss parameter on every redirect
 * (RFC 9207). Clients are public: they identify themselves with a client ID
 * metadata document, or register by RFC 7591 (deprecated by MCP 2026-07-28,
 * kept for older clients). The routes under /oauth and /.well-known are
 * thin; everything they decide is here.
 */

export const ACCESS_PREFIX = "sat_";
export const REFRESH_PREFIX = "srt_";

export const CODE_MS = 60_000;
export const ACCESS_MS = 60 * 60_000;
export const REFRESH_MS = 30 * 24 * 60 * 60_000;

/** How long a client's metadata document is kept: its max-age, held to these. */
const DOCUMENT_MIN_MS = 5 * 60_000;
const DOCUMENT_MAX_MS = 24 * 60 * 60_000;
const DOCUMENT_DEFAULT_MS = 60 * 60_000;
/** A copy the document says not to keep is still used for this long. */
const DOCUMENT_FLOOR_MS = 60_000;
/** Document reads an hour, per host and in all: the consent page reads one per visit. */
const DOCUMENT_FETCHES = { host: 60, all: 600, windowMs: 60 * 60_000 };

/**
 * A registered client nobody approved goes after this. One that was
 * approved is kept this long after its last grant was made or renewed
 * (its `expiresAt`), so a person who revoked it can connect again.
 */
const NEVER_USED_CLIENT_MS = 2 * 24 * 60 * 60_000;
const USED_CLIENT_MS = 30 * 24 * 60 * 60_000;
/** The most registered clients that wait without a grant; past it registration answers 429. */
export const MAX_IDLE_CLIENTS = 5000;

const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2000;
const MAX_STATE_LENGTH = 1000;

export const SCOPES_SUPPORTED = ["read", "write"];

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function secret(prefix = ""): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

/** The issuer: the app's own address, without a trailing slash. */
export function issuer(): string {
  return new URL(env.appUrl).origin;
}

// ---------------------------------------------------------------------------
// Protected resources: what a token is for (RFC 8707, RFC 9728).

/** The paths a token may be issued for: the whole API, or one MCP address. */
const MCP = "/api/v1/mcp";
const API = "/api/v1";
const APP_SEGMENT = /^[A-Za-z0-9_-]{1,100}$/;

/** A resource path we serve, or null. "" is the root's metadata: the whole API. */
function resourcePath(path: string): string | null {
  const p = path.replace(/\/+$/, "");
  if (p === "" || p === API || p === MCP || p === `${MCP}/read`) return p;
  const app = /^\/api\/v1\/mcp\/apps\/([^/]+)$/.exec(p);
  return app && APP_SEGMENT.test(app[1]) ? p : null;
}

/**
 * A resource indicator as we store it: ours, absolute, no fragment, scheme
 * and host lowercased, no trailing slash. Null for anything else.
 */
export function canonicalResource(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.hash !== "" || value.includes("#") || url.search !== "") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.origin !== issuer()) return null;
  const path = resourcePath(url.pathname);
  return path === null ? null : `${url.origin}${path}`;
}

/** The resource a token is issued for when the client names none: the whole API. */
export function defaultResource(): string {
  return `${issuer()}${API}`;
}

/** The path a resource covers; the root's is the whole API. */
function coveredPath(resource: string): string {
  const path = new URL(resource).pathname.replace(/\/+$/, "");
  return path === "" ? API : path;
}

/**
 * Whether a token for `resource` may be used at `pathname`: at the address
 * it names or below it. A token for the whole API works at every MCP
 * address; one for /api/v1/mcp/read only there.
 */
export function resourceCovers(resource: string, pathname: string): boolean {
  return pathCovers(coveredPath(resource), pathname);
}

function pathCovers(covered: string, pathname: string): boolean {
  return pathname === covered || pathname.startsWith(`${covered}/`);
}

/**
 * A path with the app segment of an app's MCP address given as the app's
 * id (a team's own, by id or slug), so the address by slug and by id are
 * one, and a rename changes neither. A path of no app of the team stays.
 */
function appIdPath(db: Db, teamId: string, pathname: string): string {
  const m = /^(\/api\/v1\/mcp\/apps\/)([^/]+)(.*)$/.exec(pathname);
  if (!m || !APP_SEGMENT.test(m[2])) return pathname;
  const rows = db
    .select({ id: app.id, slug: app.slug })
    .from(app)
    .where(
      and(eq(app.teamId, teamId), or(eq(app.id, m[2]), eq(app.slug, m[2]))),
    )
    .all();
  const found =
    rows.find((r) => r.id === m[2]) ?? rows.find((r) => r.slug === m[2]);
  return found ? `${m[1]}${found.id}${m[3]}` : pathname;
}

/** A resource (an address of ours) with its app segment given as the app's id. */
function appIdResource(db: Db, teamId: string, resource: string): string {
  const url = new URL(resource);
  return `${url.origin}${appIdPath(db, teamId, url.pathname.replace(/\/+$/, ""))}`;
}

/**
 * Whether a grant's token may be used at `pathname`: resourceCovers, with
 * the app in either address taken as the app's id, so a token for an app's
 * slug works at its id and the other way round.
 */
export function grantCovers(
  db: Db,
  grant: { teamId: string; resource: string },
  pathname: string,
): boolean {
  return pathCovers(
    appIdPath(db, grant.teamId, coveredPath(grant.resource)),
    appIdPath(db, grant.teamId, pathname),
  );
}

/** Whether `inner` names the same address as `outer`, or one below it. */
function narrows(inner: string, outer: string): boolean {
  return resourceCovers(outer, coveredPath(inner));
}

/** The protected resource a request path belongs to, for its 401. */
export function protectedResourceFor(pathname: string): string {
  const app = /^\/api\/v1\/mcp\/apps\/([^/]+)/.exec(pathname);
  if (app && APP_SEGMENT.test(app[1])) return `${MCP}/apps/${app[1]}`;
  if (pathname === `${MCP}/read` || pathname.startsWith(`${MCP}/read/`))
    return `${MCP}/read`;
  if (pathname === MCP || pathname.startsWith(`${MCP}/`)) return MCP;
  return API;
}

/** Where a protected resource's metadata is (RFC 9728, the path form). */
export function resourceMetadataUrl(pathname: string): string {
  return `${issuer()}/.well-known/oauth-protected-resource${protectedResourceFor(pathname)}`;
}

/** The scopes a request to this path needs, for the challenge. */
function scopesFor(pathname: string): string {
  return protectedResourceFor(pathname) === `${MCP}/read`
    ? "read"
    : "read write";
}

/**
 * A WWW-Authenticate value for a 401 or a 403 at this path (RFC 6750,
 * RFC 9728). It points at the OAuth metadata, so a client can sign its
 * person in.
 */
export function challenge(
  pathname: string,
  error?: {
    error: "invalid_token" | "insufficient_scope";
    description: string;
  },
): string {
  const parts: string[] = [];
  if (error) parts.push(`error="${error.error}"`);
  parts.push(`resource_metadata="${resourceMetadataUrl(pathname)}"`);
  if (error)
    parts.push(`error_description="${error.description.replace(/"/g, "'")}"`);
  parts.push(
    `scope="${error?.error === "insufficient_scope" ? "read write" : scopesFor(pathname)}"`,
  );
  return `Bearer ${parts.join(", ")}`;
}

/** The protected resource metadata at /.well-known/oauth-protected-resource{path}, or null. */
export function protectedResourceMetadata(path: string) {
  const p = resourcePath(path);
  if (p === null) return null;
  return {
    resource: `${issuer()}${p}`,
    authorization_servers: [issuer()],
    scopes_supported: p === `${MCP}/read` ? ["read"] : SCOPES_SUPPORTED,
    bearer_methods_supported: ["header"],
    resource_name: p.startsWith(MCP)
      ? `${setting("appName")} MCP`
      : `${setting("appName")} API`,
    resource_documentation: `${issuer()}/docs/api`,
  };
}

/** The authorization server metadata (RFC 8414). */
export function authorizationServerMetadata() {
  const iss = issuer();
  return {
    issuer: iss,
    authorization_endpoint: `${iss}/oauth/authorize`,
    token_endpoint: `${iss}/oauth/token`,
    registration_endpoint: `${iss}/oauth/register`,
    revocation_endpoint: `${iss}/oauth/revoke`,
    scopes_supported: SCOPES_SUPPORTED,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
    service_documentation: `${iss}/docs/api`,
  };
}

// ---------------------------------------------------------------------------
// Clients and their redirect URIs.

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

function isLoopback(url: URL): boolean {
  return LOOPBACK.has(url.hostname.toLowerCase());
}

/**
 * Why a redirect URI cannot be registered, or null when it can: an absolute
 * https address, or http on this computer (MCP: "All redirect URIs MUST be
 * either localhost or use HTTPS"), with no fragment.
 */
export function redirectUriProblem(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_URI_LENGTH)
    return "A redirect URI has to be an address.";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "A redirect URI has to be an absolute address.";
  }
  if (url.hash !== "" || value.includes("#"))
    return "A redirect URI cannot have a fragment.";
  if (url.username !== "" || url.password !== "")
    return "A redirect URI cannot carry a user name or password.";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && isLoopback(url)) return null;
  return "A redirect URI has to use https, or http on 127.0.0.1, [::1] or localhost.";
}

/** A client's redirect URIs. */
export function redirectUrisOf(client: OAuthClient): string[] {
  try {
    const parsed = JSON.parse(client.redirectUris) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((u): u is string => typeof u === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * Whether a redirect URI is one the client registered: the same string,
 * except that a native client's loopback address may name any port
 * (RFC 8252, 7.3), since it gets one from the system when it starts.
 */
export function redirectMatches(client: OAuthClient, uri: string): boolean {
  const registered = redirectUrisOf(client);
  if (registered.includes(uri)) return true;
  if (client.applicationType !== "native") return false;
  let asked: URL;
  try {
    asked = new URL(uri);
  } catch {
    return false;
  }
  if (asked.protocol !== "http:" || !isLoopback(asked)) return false;
  return registered.some((r) => {
    const reg = new URL(r);
    return (
      reg.protocol === "http:" &&
      reg.hostname.toLowerCase() === asked.hostname.toLowerCase() &&
      reg.pathname === asked.pathname &&
      reg.search === asked.search
    );
  });
}

/**
 * The application type a client is treated as: what it says, or native
 * when it says nothing and every redirect URI is on this computer (a web
 * application elsewhere cannot use those).
 */
function applicationTypeOf(given: unknown, uris: string[]): "web" | "native" {
  if (given === "native" || given === "web") return given;
  return uris.every((u) => isLoopback(new URL(u))) ? "native" : "web";
}

export class OAuthError extends Error {
  constructor(
    public error: string,
    public description: string,
    public status = 400,
  ) {
    super(description);
  }
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t === "" ? null : t.slice(0, max);
}

/** An https address to show, or null. */
function httpsUri(value: unknown): string | null {
  const t = text(value, MAX_URI_LENGTH);
  if (t === null) return null;
  try {
    return new URL(t).protocol === "https:" ? t : null;
  } catch {
    return null;
  }
}

/** The redirect URIs out of registration metadata, or a thrown OAuthError. */
function readRedirectUris(value: unknown, error: string): string[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new OAuthError(
      error,
      "redirect_uris has to list at least one address.",
    );
  if (value.length > MAX_REDIRECT_URIS)
    throw new OAuthError(error, `At most ${MAX_REDIRECT_URIS} redirect URIs.`);
  for (const uri of value) {
    const problem = redirectUriProblem(uri);
    if (problem) throw new OAuthError(error, problem);
  }
  return [...new Set(value as string[])];
}

/** What only public clients may say: no secret, no way to authenticate. */
function refuseSecrets(meta: Record<string, unknown>, error: string): void {
  const method = meta.token_endpoint_auth_method;
  if (method !== undefined && method !== "none")
    throw new OAuthError(
      error,
      "Only public clients: token_endpoint_auth_method has to be none.",
    );
  if (meta.client_secret !== undefined)
    throw new OAuthError(error, "Public clients have no client_secret.");
}

/**
 * Registers a public client (RFC 7591). A client that asks for a secret is
 * given none: token_endpoint_auth_method comes back as none, which RFC 7591
 * allows the server to substitute.
 */
export function registerClient(
  db: Db,
  body: Record<string, unknown>,
  now: number,
) {
  const uris = readRedirectUris(body.redirect_uris, "invalid_redirect_uri");
  const grantTypes = body.grant_types;
  if (
    grantTypes !== undefined &&
    (!Array.isArray(grantTypes) ||
      !grantTypes.includes("authorization_code") ||
      grantTypes.some(
        (g) => g !== "authorization_code" && g !== "refresh_token",
      ))
  )
    throw new OAuthError(
      "invalid_client_metadata",
      "grant_types can be authorization_code and refresh_token.",
    );
  const responseTypes = body.response_types;
  if (
    responseTypes !== undefined &&
    (!Array.isArray(responseTypes) || responseTypes.some((r) => r !== "code"))
  )
    throw new OAuthError(
      "invalid_client_metadata",
      "response_types can only be code.",
    );
  const given = body.application_type;
  if (given !== undefined && given !== "web" && given !== "native")
    throw new OAuthError(
      "invalid_client_metadata",
      "application_type is web or native.",
    );
  // Registrations nobody approves pile up; past the cap, the stale ones go
  // first and a fresh one is refused only if that was not enough.
  if (idleClients(db) >= MAX_IDLE_CLIENTS) {
    pruneClients(db, now);
    if (idleClients(db) >= MAX_IDLE_CLIENTS)
      throw new OAuthError(
        "temporarily_unavailable",
        "Too many clients are waiting to be approved. Try again later.",
        429,
      );
  }
  const row: OAuthClient = {
    id: `cl_${randomBytes(16).toString("base64url")}`,
    kind: "registered",
    name: text(body.client_name, 100),
    uri: httpsUri(body.client_uri),
    redirectUris: JSON.stringify(uris),
    applicationType: applicationTypeOf(given, uris),
    createdAt: now,
    fetchedAt: null,
    expiresAt: null,
  };
  db.insert(oauthClient).values(row).run();
  return {
    client_id: row.id,
    client_id_issued_at: Math.floor(now / 1000),
    ...(row.name ? { client_name: row.name } : {}),
    ...(row.uri ? { client_uri: row.uri } : {}),
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: row.applicationType,
  };
}

/**
 * Whether a client_id is a metadata document's address: https, a path,
 * no fragment, no user name, no dot segments (the draft, section 3).
 */
export function isDocumentClientId(value: string): boolean {
  if (!value.startsWith("https://") || value.length > MAX_URI_LENGTH)
    return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.pathname !== "/" &&
    url.hash === "" &&
    !value.includes("#") &&
    url.username === "" &&
    url.password === "" &&
    !/(^|\/)\.\.?(\/|$)/.test(value.slice(url.origin.length).split("?")[0])
  );
}

/** A client's metadata document, read and checked, or a thrown OAuthError. */
function readDocument(
  url: string,
  raw: string,
): Pick<OAuthClient, "name" | "uri" | "redirectUris" | "applicationType"> {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new OAuthError(
      "invalid_client",
      "The client's document is not JSON.",
    );
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc))
    throw new OAuthError(
      "invalid_client",
      "The client's document is not an object.",
    );
  const meta = doc as Record<string, unknown>;
  if (meta.client_id !== url)
    throw new OAuthError(
      "invalid_client",
      "The client's document names another client_id.",
    );
  refuseSecrets(meta, "invalid_client");
  const uris = readRedirectUris(meta.redirect_uris, "invalid_client");
  const name = text(meta.client_name, 100);
  if (name === null)
    throw new OAuthError(
      "invalid_client",
      "The client's document has no client_name.",
    );
  return {
    name,
    uri: httpsUri(meta.client_uri),
    redirectUris: JSON.stringify(uris),
    applicationType: applicationTypeOf(meta.application_type, uris),
  };
}

const documentFetches = new Map<string, { count: number; resetAt: number }>();

/** Counts one document read against its host and all reads; false when either is spent. */
function mayFetchDocument(url: string, now: number): boolean {
  if (documentFetches.size > 2_000)
    for (const [k, b] of documentFetches)
      if (b.resetAt <= now) documentFetches.delete(k);
  const charge = (key: string, limit: number) => {
    const b = documentFetches.get(key);
    if (!b || b.resetAt <= now) {
      documentFetches.set(key, {
        count: 1,
        resetAt: now + DOCUMENT_FETCHES.windowMs,
      });
      return true;
    }
    b.count += 1;
    return b.count <= limit;
  };
  return (
    charge(`host:${new URL(url).host}`, DOCUMENT_FETCHES.host) &&
    charge("all", DOCUMENT_FETCHES.all)
  );
}

/**
 * The client a client_id names: a registered one, or the metadata document
 * at that address, from its kept copy while it is fresh and read again
 * after. A document that cannot be read or does not hold up is never kept.
 */
export async function resolveClient(
  db: Db,
  clientId: string,
  now: number,
  fetchDoc: FetchClientDocument = fetchClientDocument,
): Promise<OAuthClient> {
  const kept = db
    .select()
    .from(oauthClient)
    .where(eq(oauthClient.id, clientId))
    .get();
  if (kept && (kept.kind === "registered" || (kept.expiresAt ?? 0) > now))
    return kept;
  if (!isDocumentClientId(clientId))
    throw new OAuthError("invalid_client", "That client_id is not known here.");
  if (!mayFetchDocument(clientId, now)) {
    // Too many reads: a copy past its time beats none.
    if (kept) return kept;
    throw new OAuthError(
      "temporarily_unavailable",
      "Too many apps asked at once. Try again later.",
    );
  }
  let fetched;
  try {
    fetched = await fetchDoc(clientId);
  } catch (err) {
    // A copy past its time beats none here too.
    if (kept) return kept;
    throw new OAuthError(
      "invalid_client",
      err instanceof ClientDocumentError
        ? err.message
        : "The client's document did not load.",
    );
  }
  const read = readDocument(clientId, fetched.body);
  const keepMs =
    fetched.maxAge === null
      ? DOCUMENT_DEFAULT_MS
      : fetched.maxAge === 0
        ? DOCUMENT_FLOOR_MS
        : Math.min(
            DOCUMENT_MAX_MS,
            Math.max(DOCUMENT_MIN_MS, fetched.maxAge * 1000),
          );
  const row: OAuthClient = {
    id: clientId,
    kind: "document",
    ...read,
    createdAt: kept?.createdAt ?? now,
    fetchedAt: now,
    // A copy the document says not to keep is still stored, since grants
    // point at it, and read again after a minute.
    expiresAt: now + keepMs,
  };
  db.insert(oauthClient)
    .values(row)
    .onConflictDoUpdate({
      target: oauthClient.id,
      set: { ...read, fetchedAt: now, expiresAt: row.expiresAt },
    })
    .run();
  return row;
}

/**
 * What the consent page shows for a client: its name and the host it lives
 * at. A registered client says its own address, so that is shown only when
 * the client also takes its codes there; anyone could register as another
 * site otherwise.
 */
export function describeClient(client: OAuthClient): {
  name: string;
  host: string | null;
} {
  const said =
    client.kind === "document"
      ? new URL(client.id).host
      : client.uri
        ? new URL(client.uri).host
        : null;
  const proven =
    client.kind === "document" ||
    redirectUrisOf(client).some((u) => new URL(u).host === said);
  const host = proven ? said : null;
  return { name: client.name ?? host ?? "An app", host };
}

// ---------------------------------------------------------------------------
// The authorization request.

export interface AuthorizeRequest {
  client: OAuthClient;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  /** The most it asks for. */
  scope: OAuthScope;
  resource: string;
}

/** The redirect back to a client, with the issuer on it (RFC 9207). */
export function clientRedirect(
  redirectUri: string,
  params: Record<string, string | null | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params))
    if (v !== null && v !== undefined) url.searchParams.set(k, v);
  url.searchParams.set("iss", issuer());
  return url.toString();
}

export type AuthorizeOutcome =
  | { request: AuthorizeRequest }
  /** Nowhere safe to send the person back: the page says what is wrong. */
  | { fatal: string }
  /** Something the client got wrong, sent back to it. */
  | { redirect: string };

const CHALLENGE = /^[A-Za-z0-9._~-]{43,128}$/;

/** The scope a request asks for, at most: write implies read; nothing of ours, both. */
export function requestedScope(value: string | null): OAuthScope {
  const asked = (value ?? "").split(/\s+/).filter((s) => s !== "");
  if (asked.includes("write")) return "read write";
  if (asked.includes("read")) return "read";
  return "read write";
}

/**
 * Reads an authorization request (OAuth 2.1, 4.1.1). The client and its
 * redirect URI are checked first: until both hold up, an error is shown
 * and nobody is sent anywhere (4.1.2.1). After that, errors go back to the
 * client.
 */
export async function readAuthorizeRequest(
  db: Db,
  params: URLSearchParams,
  now: number,
  fetchDoc?: FetchClientDocument,
): Promise<AuthorizeOutcome> {
  const clientId = params.get("client_id");
  if (!clientId) return { fatal: "The app did not say which app it is." };
  let client: OAuthClient;
  try {
    client = await resolveClient(db, clientId, now, fetchDoc);
  } catch (err) {
    return {
      fatal:
        err instanceof OAuthError
          ? err.description
          : "The app is not known here.",
    };
  }
  const asked = params.get("redirect_uri");
  const registered = redirectUrisOf(client);
  let redirectUri: string;
  if (asked !== null) {
    if (!redirectMatches(client, asked))
      return {
        fatal:
          "The app asked to send you back to an address it did not register.",
      };
    redirectUri = asked;
  } else if (registered.length === 1) {
    redirectUri = registered[0];
  } else {
    return { fatal: "The app did not say where to send you back." };
  }
  const state = params.get("state");
  const back = (error: string, description: string): AuthorizeOutcome => ({
    redirect: clientRedirect(redirectUri, {
      error,
      error_description: description,
      state,
    }),
  });
  if (state !== null && state.length > MAX_STATE_LENGTH)
    return back("invalid_request", "state is too long.");
  if (params.get("response_type") !== "code")
    return back("unsupported_response_type", "Only response_type=code.");
  const codeChallenge = params.get("code_challenge");
  if (!codeChallenge || !CHALLENGE.test(codeChallenge))
    return back("invalid_request", "PKCE is required: send code_challenge.");
  if (params.get("code_challenge_method") !== "S256")
    return back("invalid_request", "code_challenge_method has to be S256.");
  const resources = params.getAll("resource");
  if (resources.length > 1)
    return back("invalid_target", "Ask for one resource at a time.");
  let resource = defaultResource();
  if (resources.length === 1) {
    const canonical = canonicalResource(resources[0]);
    if (!canonical)
      return back("invalid_target", "That resource is not served here.");
    resource = canonical;
  }
  return {
    request: {
      client,
      redirectUri,
      state,
      codeChallenge,
      scope: requestedScope(params.get("scope")),
      resource,
    },
  };
}

/** Makes the code a decision sends back. */
export function issueCode(
  db: Db,
  request: AuthorizeRequest,
  decision: {
    userId: string;
    teamId: string;
    scope: OAuthScope;
    appId: string | null;
  },
  now: number,
): string {
  const code = secret();
  db.insert(oauthCode)
    .values({
      codeHash: hashSecret(code),
      clientId: request.client.id,
      userId: decision.userId,
      teamId: decision.teamId,
      scope: decision.scope,
      appId: decision.appId,
      resource: request.resource,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      createdAt: now,
      expiresAt: now + CODE_MS,
    })
    .run();
  return code;
}

// ---------------------------------------------------------------------------
// The token endpoint.

export interface TokenAnswer {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: OAuthScope;
}

/**
 * The person's role on the team now, or undefined when they cannot open it:
 * off the team, or the team requires
 * two-factor sign-in and they have none.
 */
export function personTeam(db: Db, personId: string, teamId: string) {
  return teamOf(db, personId, teamId);
}

/**
 * Marks a registered client as used: it is kept for a month from now even
 * if its grants go (a registered client has no other use for `expiresAt`).
 */
function keepClient(db: Db, clientId: string, now: number): void {
  db.update(oauthClient)
    .set({ expiresAt: now + USED_CLIENT_MS })
    .where(
      and(eq(oauthClient.id, clientId), eq(oauthClient.kind, "registered")),
    )
    .run();
}

/** A new access token (with `scope`) and refresh token (with the grant's). */
function mint(
  db: Db,
  grant: { id: string; scope: OAuthScope },
  scope: OAuthScope,
  now: number,
): TokenAnswer {
  const access = secret(ACCESS_PREFIX);
  const refresh = secret(REFRESH_PREFIX);
  db.insert(oauthToken)
    .values([
      {
        id: newId(),
        grantId: grant.id,
        kind: "access",
        tokenHash: hashSecret(access),
        scope,
        createdAt: now,
        expiresAt: now + ACCESS_MS,
      },
      {
        id: newId(),
        grantId: grant.id,
        kind: "refresh",
        tokenHash: hashSecret(refresh),
        scope: grant.scope,
        createdAt: now,
        expiresAt: now + REFRESH_MS,
      },
    ])
    .run();
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: Math.floor(ACCESS_MS / 1000),
    refresh_token: refresh,
    scope,
  };
}

/**
 * Runs a token step in one transaction. A refusal is returned, not thrown,
 * so what the step wrote before refusing (a code spent, a grant revoked
 * for a reused code or refresh token) is kept; then it is thrown.
 */
function step(db: Db, fn: (tx: Db) => TokenAnswer | OAuthError): TokenAnswer {
  const out = db.transaction((tx) => fn(tx as unknown as Db));
  if (out instanceof OAuthError) throw out;
  return out;
}

function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** An API key that went with a grant, as the audit log names it. */
export interface GoneKey {
  id: string;
  name: string;
  prefix: string;
  /** The app's name when the key was made. */
  app: string | null;
}

/**
 * Drops a grant and its tokens, and the API keys its tokens made: a key
 * made through a connected app does not outlive a connection someone ended
 * on purpose or that is no longer safe. Returns those keys. A grant that
 * goes some other way (the daily tidy once it has run out, a client
 * removed) leaves its keys working: the foreign key only clears their
 * grant.
 */
function dropGrant(db: Db, grantId: string): GoneKey[] {
  const keys = db
    .delete(apiKey)
    .where(eq(apiKey.oauthGrantId, grantId))
    .returning({
      id: apiKey.id,
      name: apiKey.name,
      prefix: apiKey.prefix,
      app: apiKey.oauthApp,
    })
    .all();
  db.delete(oauthGrant).where(eq(oauthGrant.id, grantId)).run();
  return keys;
}

/** A resource the token request names, checked against what was approved; null when it is not. */
function narrowedResource(
  db: Db,
  teamId: string,
  asked: string | null,
  approved: string,
): string | null {
  if (asked === null || asked === "") return approved;
  const canonical = canonicalResource(asked);
  return canonical &&
    narrows(
      appIdResource(db, teamId, canonical),
      appIdResource(db, teamId, approved),
    )
    ? canonical
    : null;
}

const wrongResource = () =>
  new OAuthError(
    "invalid_target",
    "That resource is not the one that was approved.",
  );

/** grant_type=authorization_code, with PKCE (OAuth 2.1, 4.1.3). */
export function redeemCode(
  db: Db,
  params: URLSearchParams,
  clientId: string,
  now: number,
): TokenAnswer {
  const code = params.get("code");
  if (!code) throw new OAuthError("invalid_request", "Send the code.");
  const verifier = params.get("code_verifier");
  if (!verifier)
    throw new OAuthError("invalid_request", "Send the code_verifier.");
  return step(db, (tx) => {
    const row = tx
      .select()
      .from(oauthCode)
      .where(eq(oauthCode.codeHash, hashSecret(code)))
      .get();
    const bad = (why: string) => new OAuthError("invalid_grant", why);
    if (!row || row.clientId !== clientId)
      return bad("That code is not valid.");
    if (row.usedAt !== null) {
      // Used before: whatever the first use got is revoked (4.1.3).
      if (row.grantId) dropGrant(tx, row.grantId);
      return bad("That code was used already.");
    }
    // One try per code, whatever its outcome.
    tx.update(oauthCode)
      .set({ usedAt: now })
      .where(eq(oauthCode.codeHash, row.codeHash))
      .run();
    if (row.expiresAt <= now) return bad("That code has expired.");
    // OAuth 2.1 dropped redirect_uri from this request (PKCE binds the
    // code, 10.2); a 2.0 client still sends it, and then it has to match.
    const redirectUri = params.get("redirect_uri");
    if (redirectUri !== null && redirectUri !== row.redirectUri)
      return bad("redirect_uri is not the one the code was sent to.");
    if (!CHALLENGE.test(verifier) || s256(verifier) !== row.codeChallenge)
      return bad("code_verifier does not match the code_challenge.");
    const asked = narrowedResource(
      tx,
      row.teamId,
      params.get("resource"),
      row.resource,
    );
    if (asked === null) return wrongResource();
    // Kept with the app as its id, so a rename does not strand the token.
    const resource = appIdResource(tx, row.teamId, asked);
    if (!personTeam(tx, row.userId, row.teamId))
      return bad("The person who approved is no longer on that team.");
    const grant = { id: newId(), scope: row.scope };
    tx.insert(oauthGrant)
      .values({
        id: grant.id,
        clientId: row.clientId,
        userId: row.userId,
        teamId: row.teamId,
        scope: row.scope,
        appId: row.appId,
        resource,
        createdAt: now,
        expiresAt: now + REFRESH_MS,
      })
      .run();
    tx.update(oauthCode)
      .set({ grantId: grant.id })
      .where(eq(oauthCode.codeHash, row.codeHash))
      .run();
    keepClient(tx, row.clientId, now);
    return mint(tx, grant, row.scope, now);
  });
}

/** grant_type=refresh_token: a new pair, the old refresh token revoked (OAuth 2.1, 4.3). */
export function refreshGrant(
  db: Db,
  params: URLSearchParams,
  clientId: string,
  now: number,
): TokenAnswer {
  const refresh = params.get("refresh_token");
  if (!refresh)
    throw new OAuthError("invalid_request", "Send the refresh_token.");
  return step(db, (tx) => {
    const row = tx
      .select({ token: oauthToken, grant: oauthGrant })
      .from(oauthToken)
      .innerJoin(oauthGrant, eq(oauthGrant.id, oauthToken.grantId))
      .where(eq(oauthToken.tokenHash, hashSecret(refresh)))
      .get();
    const bad = (why: string) => new OAuthError("invalid_grant", why);
    if (!row || row.token.kind !== "refresh" || row.grant.clientId !== clientId)
      return bad("That refresh token is not valid.");
    if (row.token.revokedAt !== null) {
      // A refresh token used twice: someone else has a copy. The grant goes.
      dropGrant(tx, row.grant.id);
      return bad("That refresh token was used already.");
    }
    if (row.token.expiresAt <= now)
      return bad("That refresh token has expired.");
    let scope: OAuthScope = row.grant.scope;
    const asked = params.get("scope");
    if (asked !== null && asked.trim() !== "") {
      const wanted = requestedScope(asked);
      if (wanted === "read write" && row.grant.scope === "read")
        return new OAuthError(
          "invalid_scope",
          "The grant is for reading only.",
        );
      scope = wanted;
    }
    // Tokens are checked against the grant's resource, so a refresh may
    // name that one or none; a narrower one would not hold.
    const resource = params.get("resource");
    if (resource !== null && resource !== "") {
      const asked = canonicalResource(resource);
      const team = row.grant.teamId;
      if (
        asked === null ||
        appIdResource(tx, team, asked) !==
          appIdResource(tx, team, row.grant.resource)
      )
        return wrongResource();
    }
    if (!personTeam(tx, row.grant.userId, row.grant.teamId)) {
      dropGrant(tx, row.grant.id);
      return bad("The person who approved is no longer on that team.");
    }
    tx.update(oauthToken)
      .set({ revokedAt: now })
      .where(eq(oauthToken.id, row.token.id))
      .run();
    tx.update(oauthGrant)
      .set({ expiresAt: now + REFRESH_MS })
      .where(eq(oauthGrant.id, row.grant.id))
      .run();
    keepClient(tx, row.grant.clientId, now);
    return mint(tx, row.grant, scope, now);
  });
}

/**
 * The client a token request is from: client_id in the body, or in HTTP
 * Basic with an empty password. Public clients only, so nothing else.
 */
export function tokenClientId(
  params: URLSearchParams,
  authorization: string | null,
): string {
  const basic = /^Basic\s+(\S+)$/i.exec(authorization ?? "");
  let fromHeader: string | null = null;
  if (basic) {
    const decoded = Buffer.from(basic[1], "base64").toString("utf8");
    try {
      fromHeader = decodeURIComponent(decoded.split(":")[0]);
    } catch {
      throw new OAuthError(
        "invalid_client",
        "That client_id is not valid.",
        401,
      );
    }
  }
  const fromBody = params.get("client_id");
  if (fromHeader !== null && fromBody !== null && fromHeader !== fromBody)
    throw new OAuthError("invalid_client", "Two different client_ids.", 401);
  const id = fromHeader ?? fromBody;
  if (!id) throw new OAuthError("invalid_client", "Send the client_id.", 401);
  return id;
}

/** Answers a token request (form-encoded, as OAuth asks). */
export function tokenRequest(
  db: Db,
  params: URLSearchParams,
  authorization: string | null,
  now: number,
): TokenAnswer {
  const grantType = params.get("grant_type");
  const clientId = tokenClientId(params, authorization);
  const known = db
    .select({ id: oauthClient.id })
    .from(oauthClient)
    .where(eq(oauthClient.id, clientId))
    .get();
  if (!known)
    throw new OAuthError(
      "invalid_client",
      "That client_id is not known here.",
      401,
    );
  if (grantType === "authorization_code")
    return redeemCode(db, params, clientId, now);
  if (grantType === "refresh_token")
    return refreshGrant(db, params, clientId, now);
  throw new OAuthError(
    "unsupported_grant_type",
    "grant_type is authorization_code or refresh_token.",
  );
}

/**
 * Revocation (RFC 7009): a refresh token takes its grant and every token
 * of it along, an access token only itself. An unknown token, or one of
 * another client's, changes nothing and gets the same answer. Returns the
 * grant it took, and the API keys that went with it, for the audit log.
 */
export function revokeToken(
  db: Db,
  params: URLSearchParams,
  now: number,
): (OAuthGrant & { keys: GoneKey[] }) | null {
  const token = params.get("token");
  if (!token) throw new OAuthError("invalid_request", "Send the token.");
  const row = db
    .select({ token: oauthToken, grant: oauthGrant })
    .from(oauthToken)
    .innerJoin(oauthGrant, eq(oauthGrant.id, oauthToken.grantId))
    .where(eq(oauthToken.tokenHash, hashSecret(token)))
    .get();
  if (!row) return null;
  const clientId = params.get("client_id");
  if (clientId !== null && clientId !== row.grant.clientId) return null;
  if (row.token.kind === "refresh") {
    const keys = dropGrant(db, row.grant.id);
    return { ...row.grant, keys };
  }
  db.update(oauthToken)
    .set({ revokedAt: now })
    .where(eq(oauthToken.id, row.token.id))
    .run();
  return null;
}

// ---------------------------------------------------------------------------
// Using a token.

export interface AccessGrant {
  grant: OAuthGrant;
  /** The access token's own scope: the grant's, or less. */
  scope: OAuthScope;
  clientName: string;
  personEmail: string;
}

/** The grant an access token stands for, while it is good. Stamps last use. */
export function findAccess(
  db: Db,
  token: string,
  now: number,
): AccessGrant | undefined {
  if (!token.startsWith(ACCESS_PREFIX)) return undefined;
  const row = db
    .select({
      token: oauthToken,
      grant: oauthGrant,
      client: oauthClient,
      email: user.email,
    })
    .from(oauthToken)
    .innerJoin(oauthGrant, eq(oauthGrant.id, oauthToken.grantId))
    .innerJoin(oauthClient, eq(oauthClient.id, oauthGrant.clientId))
    .innerJoin(user, eq(user.id, oauthGrant.userId))
    .where(eq(oauthToken.tokenHash, hashSecret(token)))
    .get();
  if (
    !row ||
    row.token.kind !== "access" ||
    row.token.revokedAt !== null ||
    row.token.expiresAt <= now
  )
    return undefined;
  // Once a minute is enough for Connected apps.
  if (
    !env.readOnly &&
    (row.grant.lastUsedAt === null || now - row.grant.lastUsedAt > 60_000)
  )
    db.update(oauthGrant)
      .set({ lastUsedAt: now })
      .where(eq(oauthGrant.id, row.grant.id))
      .run();
  return {
    grant: row.grant,
    scope: row.token.scope,
    clientName: describeClient(row.client).name,
    personEmail: row.email,
  };
}

// ---------------------------------------------------------------------------
// Account, Connected apps.

export interface ConnectedApp {
  id: string;
  client: { name: string; host: string | null };
  teamId: string;
  scope: OAuthScope;
  appId: string | null;
  appName: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  /** API keys its tokens made, which go if it is revoked. */
  keys: number;
}

/** How many API keys each of these grants made, by grant id. */
function keysMade(db: Db, grantIds: string[]): Map<string, number> {
  if (grantIds.length === 0) return new Map();
  return new Map(
    db
      .select({ grantId: apiKey.oauthGrantId, n: count() })
      .from(apiKey)
      .where(inArray(apiKey.oauthGrantId, grantIds))
      .groupBy(apiKey.oauthGrantId)
      .all()
      .flatMap((r) => (r.grantId === null ? [] : [[r.grantId, r.n] as const])),
  );
}

/** A person's grants that still work, newest first. */
export function grantsOf(
  db: Db,
  personId: string,
  now: number,
): ConnectedApp[] {
  const rows = db
    .select({ grant: oauthGrant, client: oauthClient, appName: app.name })
    .from(oauthGrant)
    .innerJoin(oauthClient, eq(oauthClient.id, oauthGrant.clientId))
    .leftJoin(app, eq(app.id, oauthGrant.appId))
    .where(eq(oauthGrant.userId, personId))
    .orderBy(asc(oauthGrant.createdAt))
    .all()
    .filter((r) => r.grant.expiresAt > now)
    .reverse();
  const made = keysMade(
    db,
    rows.map((r) => r.grant.id),
  );
  return rows.map((r) => ({
    id: r.grant.id,
    client: describeClient(r.client),
    teamId: r.grant.teamId,
    scope: r.grant.scope,
    appId: r.grant.appId,
    appName: r.appName,
    createdAt: r.grant.createdAt,
    lastUsedAt: r.grant.lastUsedAt,
    keys: made.get(r.grant.id) ?? 0,
  }));
}

/**
 * Revokes one of a person's own grants. Returns it with the API keys that
 * went with it, or undefined when it is not theirs.
 */
export function revokePersonGrant(
  db: Db,
  personId: string,
  grantId: string,
): (OAuthGrant & { clientName: string; keys: GoneKey[] }) | undefined {
  const row = db
    .select({ grant: oauthGrant, client: oauthClient })
    .from(oauthGrant)
    .innerJoin(oauthClient, eq(oauthClient.id, oauthGrant.clientId))
    .where(and(eq(oauthGrant.id, grantId), eq(oauthGrant.userId, personId)))
    .get();
  if (!row) return undefined;
  const keys = dropGrant(db, row.grant.id);
  return {
    ...row.grant,
    clientName: describeClient(row.client).name,
    keys,
  };
}

/** The name a client goes by, for the audit log. */
export function clientName(db: Db, clientId: string): string {
  const row = db
    .select()
    .from(oauthClient)
    .where(eq(oauthClient.id, clientId))
    .get();
  return row ? describeClient(row).name : clientId;
}

/** Clients no grant and no code points at. */
function withoutGrants(db: Db) {
  return and(
    notExists(
      db
        .select({ id: oauthGrant.id })
        .from(oauthGrant)
        .where(eq(oauthGrant.clientId, oauthClient.id)),
    ),
    notExists(
      db
        .select({ id: oauthCode.codeHash })
        .from(oauthCode)
        .where(eq(oauthCode.clientId, oauthClient.id)),
    ),
  );
}

/** How many registered clients wait without a grant or a code. */
function idleClients(db: Db): number {
  return (
    db
      .select({ n: count() })
      .from(oauthClient)
      .where(and(eq(oauthClient.kind, "registered"), withoutGrants(db)))
      .get()?.n ?? 0
  );
}

/**
 * Removes the clients nothing points at: registered ones nobody ever
 * approved after two days, those that were approved a month after their
 * last grant, and documents' copies long out of date.
 */
function pruneClients(db: Db, now: number): number {
  return db
    .delete(oauthClient)
    .where(
      and(
        withoutGrants(db),
        or(
          and(
            eq(oauthClient.kind, "registered"),
            or(
              and(
                isNull(oauthClient.expiresAt),
                lt(oauthClient.createdAt, now - NEVER_USED_CLIENT_MS),
              ),
              lt(oauthClient.expiresAt, now),
            ),
          ),
          and(
            eq(oauthClient.kind, "document"),
            isNotNull(oauthClient.expiresAt),
            lt(oauthClient.expiresAt, now - DOCUMENT_MAX_MS),
          ),
        ),
      ),
    )
    .run().changes;
}

/**
 * The daily tidy: codes and tokens past their time, grants whose refresh
 * tokens all ran out, registered clients nobody approved in two days (or
 * a month after the last grant of one that was), and documents' copies
 * with nothing pointing at them. API keys a gone grant made stay.
 */
export function pruneOAuth(db: Db, now: number): number {
  let n = 0;
  n += db
    .delete(oauthCode)
    .where(lt(oauthCode.expiresAt, now - CODE_MS))
    .run().changes;
  n += db.delete(oauthToken).where(lt(oauthToken.expiresAt, now)).run().changes;
  n += db.delete(oauthGrant).where(lt(oauthGrant.expiresAt, now)).run().changes;
  return n + pruneClients(db, now);
}
