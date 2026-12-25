import { request } from "node:https";
import { resolvePublicUrl } from "./net";
import { env } from "./env";

/*
 * Reads what a team's identity provider publishes about itself: an OIDC
 * discovery document or SAML metadata, at an address the team typed. Only
 * https and public addresses, except for an origin in SSO_TRUSTED_ORIGINS
 * (an identity provider on a private network); no redirects, five seconds
 * and half a megabyte at most. The name is resolved once, checked, and the
 * connection made to the address that was checked, so a second answer
 * from DNS cannot point it somewhere private.
 */

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 512 * 1024;

export class SsoFetchError extends Error {}

/** An address checked to be one we may ask: trusted, or https and public. */
async function checked(url: string): Promise<{
  parsed: URL;
  trusted: boolean;
  lookup?: Awaited<ReturnType<typeof resolvePublicUrl>>;
}> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SsoFetchError("That is not a full address.");
  }
  if (env.ssoTrustedOrigins.includes(parsed.origin))
    return { parsed, trusted: true };
  if (parsed.protocol !== "https:")
    throw new SsoFetchError("The address has to use https.");
  try {
    const lookup = await resolvePublicUrl(parsed.toString());
    return { parsed, trusted: false, lookup };
  } catch {
    throw new SsoFetchError("That address is on a private network.");
  }
}

export async function fetchIdpDocument(url: string): Promise<string> {
  const { parsed, trusted, lookup } = await checked(url);
  if (trusted) return viaFetch(parsed);
  return new Promise<string>((resolve, reject) => {
    const req = request(
      parsed,
      {
        // The checked answer, in the shape node's own lookup has.
        lookup: lookup as import("node:net").LookupFunction | undefined,
        timeout: TIMEOUT_MS,
        headers: { accept: "*/*" },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new SsoFetchError(`That address answered ${status}.`));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_BYTES) {
            req.destroy();
            reject(new SsoFetchError("That answer is too large."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        res.on("error", () =>
          reject(new SsoFetchError("That address did not answer.")),
        );
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () =>
      reject(new SsoFetchError("That address did not answer.")),
    );
    req.end();
  });
}

/** An identity provider the operator trusts: fetched as it is. */
async function viaFetch(url: URL): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new SsoFetchError("That address did not answer.");
  }
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new SsoFetchError(`That address answered ${res.status}.`);
  }
  const text = await res.text();
  if (text.length > MAX_BYTES)
    throw new SsoFetchError("That answer is too large.");
  return text;
}

export interface OidcEndpoints {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksEndpoint: string;
  userInfoEndpoint?: string;
}

/** An issuer's discovery document, checked to name that issuer. */
export async function discoverOidc(issuer: string): Promise<OidcEndpoints> {
  const base = issuer.replace(/\/$/, "");
  const raw = await fetchIdpDocument(
    `${base}/.well-known/openid-configuration`,
  );
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new SsoFetchError("The discovery document is not JSON.");
  }
  const str = (key: string) =>
    typeof doc[key] === "string" ? (doc[key] as string) : undefined;
  if (str("issuer")?.replace(/\/$/, "") !== base)
    throw new SsoFetchError("The discovery document names another issuer.");
  const authorizationEndpoint = str("authorization_endpoint");
  const tokenEndpoint = str("token_endpoint");
  const jwksEndpoint = str("jwks_uri");
  if (!authorizationEndpoint || !tokenEndpoint || !jwksEndpoint)
    throw new SsoFetchError("The discovery document leaves out an endpoint.");
  const userInfoEndpoint = str("userinfo_endpoint");
  // The sign-in asks these from this server later: held to the same rule as
  // the document, so it cannot name an address inside our network.
  for (const endpoint of [tokenEndpoint, jwksEndpoint, userInfoEndpoint])
    if (endpoint !== undefined) await checked(endpoint);
  // The browser goes here, not this server, but never by another scheme.
  if (!/^https?:$/.test(URL.parse(authorizationEndpoint)?.protocol ?? ""))
    throw new SsoFetchError("The discovery document leaves out an endpoint.");
  return {
    issuer: str("issuer")!,
    authorizationEndpoint,
    tokenEndpoint,
    jwksEndpoint,
    userInfoEndpoint,
  };
}
