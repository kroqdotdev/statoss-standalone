import { rateLimited, rateRefund, retryAfterSeconds } from "./api";
import { OAuthError } from "./oauth";
import { visitorKey } from "./trusted-proxies";

/*
 * What the OAuth endpoints share: answers any origin may read (every
 * request here carries what it needs in its body, never a cookie; the MCP
 * endpoints send no CORS headers, so a client in a browser calls them
 * through its own server), OAuth's error shape, form bodies, and the rate
 * limits on the token, register and revoke endpoints.
 */

export const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, mcp-protocol-version",
  "access-control-max-age": "86400",
};

/** The answer to a CORS preflight. */
export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

/** A JSON answer that no cache keeps (RFC 6749, 5.1). */
export function oauthJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { ...CORS, "cache-control": "no-store", pragma: "no-cache" },
  });
}

/** Metadata documents: the same for everyone, kept an hour. */
export function metadataJson(body: unknown): Response {
  return Response.json(body, {
    headers: { ...CORS, "cache-control": "public, max-age=3600" },
  });
}

export function oauthErrorResponse(err: OAuthError): Response {
  return Response.json(
    { error: err.error, error_description: err.description },
    {
      status: err.status,
      headers: {
        ...CORS,
        "cache-control": "no-store",
        pragma: "no-cache",
        ...(err.status === 401
          ? { "www-authenticate": 'Basic realm="oauth"' }
          : {}),
        ...(err.status === 429 ? { "retry-after": "3600" } : {}),
      },
    },
  );
}

/** The largest body an OAuth endpoint reads. */
const MAX_BODY = 16 * 1024;

/**
 * A request body as parameters: form-encoded, as OAuth sends it, or a JSON
 * object, which some clients send instead.
 */
export async function bodyParams(request: Request): Promise<URLSearchParams> {
  const raw = await request.text();
  if (raw.length > MAX_BODY)
    throw new OAuthError("invalid_request", "The body is too large.");
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) return new URLSearchParams(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OAuthError("invalid_request", "The body is not JSON.");
  }
  const params = new URLSearchParams();
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
    for (const [k, v] of Object.entries(parsed))
      if (typeof v === "string") params.append(k, v);
  return params;
}

/** A JSON object body (registration), or a thrown OAuthError. */
export async function bodyObject(
  request: Request,
  error: string,
): Promise<Record<string, unknown>> {
  const raw = await request.text();
  if (raw.length > MAX_BODY)
    throw new OAuthError(error, "The body is too large.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OAuthError(error, "The body is not JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new OAuthError(error, "The body has to be a JSON object.");
  return parsed as Record<string, unknown>;
}

/**
 * Gives back what `limited` charged at `chargedAt` for a request that then
 * was not accepted, so only accepted ones count against the limits.
 */
export function refundLimit(
  request: Request,
  endpoint: string,
  limits: { windowMs: number },
  chargedAt: number,
): void {
  rateRefund(`oauth-${endpoint}:${visitorKey(request)}`, chargedAt, limits);
  rateRefund(`oauth-${endpoint}`, chargedAt, limits);
}

/**
 * Charges one request to a visitor's bucket and to the endpoint's whole
 * bucket; a 429 when either is full.
 */
export function limited(
  request: Request,
  endpoint: string,
  limits: { each: number; all: number; windowMs: number },
  now = Date.now(),
): Response | null {
  const mine = `oauth-${endpoint}:${visitorKey(request)}`;
  const everyone = `oauth-${endpoint}`;
  const own = (limit: number) => ({ limit, windowMs: limits.windowMs });
  const over =
    rateLimited(mine, now, 1, own(limits.each)) ||
    rateLimited(everyone, now, 1, own(limits.all));
  if (!over) return null;
  const wait = Math.max(
    retryAfterSeconds(mine, now),
    rateLimited(everyone, now, 0, own(limits.all))
      ? retryAfterSeconds(everyone, now)
      : 1,
  );
  return Response.json(
    {
      error: "temporarily_unavailable",
      error_description: "Too many requests. Try again later.",
    },
    {
      status: 429,
      headers: {
        ...CORS,
        "cache-control": "no-store",
        "retry-after": String(wait),
      },
    },
  );
}
