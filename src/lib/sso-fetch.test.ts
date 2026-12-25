import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverOidc } from "./sso-fetch";

/* A provider on a trusted origin, whose document names other addresses. */

const ISSUER = "https://idp.example.test";
let doc: Record<string, unknown>;

beforeEach(() => {
  doc = {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    jwks_uri: `${ISSUER}/keys`,
  };
  vi.stubEnv("SSO_TRUSTED_ORIGINS", ISSUER);
  vi.stubEnv("ALLOW_PRIVATE_TARGETS", "0");
  vi.stubGlobal("fetch", async () => Response.json(doc));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("a provider's discovery document", () => {
  it("gives its endpoints", async () => {
    expect(await discoverOidc(ISSUER)).toMatchObject({
      tokenEndpoint: `${ISSUER}/token`,
      jwksEndpoint: `${ISSUER}/keys`,
    });
  });

  it.each(["token_endpoint", "jwks_uri", "userinfo_endpoint"])(
    "is refused when its %s is private or not https",
    async (name) => {
      doc[name] = "https://127.0.0.1/x";
      await expect(discoverOidc(ISSUER)).rejects.toThrow("private network");
      doc[name] = "http://169.254.169.254/latest";
      await expect(discoverOidc(ISSUER)).rejects.toThrow("https");
    },
  );

  it("is refused when the browser would be sent to a script", async () => {
    doc.authorization_endpoint = "javascript:alert(1)";
    await expect(discoverOidc(ISSUER)).rejects.toThrow();
  });
});
