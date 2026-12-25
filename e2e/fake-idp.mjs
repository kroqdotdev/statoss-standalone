/**
 * A stand-in OpenID Connect identity provider, for the browser journeys:
 * its sign-in page says yes at once for one person, Sam, and sends the
 * browser back with a code; the token endpoint answers with an ID token
 * signed by a key made at start. The app trusts it through
 * SSO_TRUSTED_ORIGINS.
 *
 *   node e2e/fake-idp.mjs   (port FAKE_IDP_PORT, default 3225)
 */
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const PORT = Number(process.env.FAKE_IDP_PORT ?? 3225);
const BASE = `http://localhost:${PORT}`;
const PERSON = {
  sub: "idp-sam",
  email: "sam@northwind-sso.example",
  name: "Sam SSO",
};

const keys = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
/** The nonce and client each code was handed out for. */
const codes = new Map();

function body(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
  });
}

function json(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", BASE);
  if (url.pathname === "/health") return json(res, 200, { ok: true });
  if (url.pathname === "/.well-known/openid-configuration")
    return json(res, 200, {
      issuer: BASE,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${BASE}/token`,
      jwks_uri: `${BASE}/jwks`,
      userinfo_endpoint: `${BASE}/userinfo`,
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      token_endpoint_auth_methods_supported: [
        "client_secret_basic",
        "client_secret_post",
      ],
    });
  if (url.pathname === "/authorize") {
    const code = `code-${codes.size + 1}`;
    codes.set(code, {
      nonce: url.searchParams.get("nonce"),
      client: url.searchParams.get("client_id"),
    });
    const back = new URL(url.searchParams.get("redirect_uri") ?? "");
    back.searchParams.set("code", code);
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }
  if (url.pathname === "/token" && req.method === "POST") {
    const code = new URLSearchParams(await body(req)).get("code") ?? "";
    const issued = codes.get(code);
    if (!issued) return json(res, 400, { error: "invalid_grant" });
    const idToken = await new SignJWT({
      ...PERSON,
      email_verified: true,
      ...(issued.nonce ? { nonce: issued.nonce } : {}),
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(BASE)
      .setAudience(issued.client ?? "")
      .setSubject(PERSON.sub)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(keys.privateKey);
    return json(res, 200, {
      access_token: "idp-access",
      token_type: "Bearer",
      expires_in: 3600,
      id_token: idToken,
    });
  }
  if (url.pathname === "/jwks") return json(res, 200, { keys: [jwk] });
  if (url.pathname === "/userinfo")
    return json(res, 200, { ...PERSON, email_verified: true });
  json(res, 404, { error: "not_found" });
}).listen(PORT, () => console.log(`fake identity provider on ${BASE}`));
