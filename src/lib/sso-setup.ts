import { X509Certificate } from "node:crypto";
import { isAPIError } from "better-auth/api";
import { and, eq, ne } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { ssoProvider } from "@/db/schema";
import { auth } from "./auth";
import {
  domainsOf,
  forgetTest,
  providerIdFor,
  serviceProviderValues,
  teamProvider,
  type SsoKind,
} from "./sso";
import { discoverOidc, fetchIdpDocument, SsoFetchError } from "./sso-fetch";

/*
 * Setting up a team's connection from the dashboard (src/lib/sso.ts). The
 * SSO plugin's endpoints are closed to the web; these call them on the
 * server with the caller's session, and the plugin checks once more that
 * the caller is the team's owner or an admin.
 */

export const SSO_KINDS: Record<
  SsoKind,
  { name: string; protocol: "saml" | "oidc" }
> = {
  entra: { name: "Microsoft Entra ID", protocol: "saml" },
  okta: { name: "Okta", protocol: "saml" },
  google: { name: "Google Workspace", protocol: "saml" },
  saml: { name: "Other SAML", protocol: "saml" },
  oidc: { name: "Other OpenID Connect", protocol: "oidc" },
};

/**
 * Where each identity provider puts the address and name in its SAML
 * answer: Entra ID under Microsoft's claim names, the others under the
 * names the setup page asks for.
 */
const SAML_MAPPING: Record<
  "entra" | "default",
  { email: string; name: string; firstName: string; lastName: string }
> = {
  entra: {
    email: "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
    name: "http://schemas.microsoft.com/identity/claims/displayname",
    firstName:
      "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
    lastName: "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname",
  },
  default: {
    email: "email",
    name: "name",
    firstName: "firstName",
    lastName: "lastName",
  },
};

export type ConnectionInput =
  | {
      kind: Exclude<SsoKind, "oidc">;
      domain: string;
      metadataUrl?: string;
      metadataXml?: string;
    }
  | {
      kind: "oidc";
      domain: string;
      issuer: string;
      clientId: string;
      clientSecret: string;
    };

type Result = { ok: true } | { error: string };

const DOMAIN =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function decode(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * What the setup needs from an IdP's SAML metadata: where to send people
 * and when its signing certificate expires. The plugin reads and checks
 * the whole document itself when the connection is saved.
 */
export function readSamlMetadata(
  xml: string,
): { ssoUrl: string; certExpiresAt: Date | null } | null {
  const services = [
    ...xml.matchAll(/<(?:[\w-]+:)?SingleSignOnService\b([^>]*)>/g),
  ].map((m) => ({
    binding: /\bBinding="([^"]*)"/.exec(m[1])?.[1] ?? "",
    location: decode(/\bLocation="([^"]*)"/.exec(m[1])?.[1] ?? ""),
  }));
  const service =
    services.find((s) => s.binding.endsWith("HTTP-Redirect")) ??
    services.find((s) => s.binding.endsWith("HTTP-POST"));
  if (!service?.location.startsWith("https://")) return null;
  const cert = /<(?:[\w-]+:)?X509Certificate>([^<]+)</.exec(xml)?.[1];
  let certExpiresAt: Date | null = null;
  if (cert)
    try {
      certExpiresAt = new Date(
        new X509Certificate(Buffer.from(cert.replace(/\s/g, ""), "base64"))
          .validTo,
      );
    } catch {
      return null;
    }
  return { ssoUrl: service.location, certExpiresAt };
}

function refusal(err: unknown, fallback: string): string {
  if (err instanceof SsoFetchError) return err.message;
  if (isAPIError(err)) return err.message || fallback;
  console.error("[sso]", err);
  return fallback;
}

/**
 * Saves the team's connection, replacing one still pending. A live one is
 * removed first, on purpose, from the setup page.
 */
export async function saveConnection(
  headers: Headers,
  teamId: string,
  input: ConnectionInput,
): Promise<Result> {
  const db = getDrizzle();
  const domain = input.domain.trim().toLowerCase().replace(/^@/, "");
  if (!DOMAIN.test(domain))
    return { error: "Enter the email domain, like acme.com." };
  const claimed = db
    .select({ domain: ssoProvider.domain })
    .from(ssoProvider)
    .where(
      and(
        eq(ssoProvider.domainVerified, true),
        ne(ssoProvider.organizationId, teamId),
      ),
    )
    .all()
    .some((p) => domainsOf(p).includes(domain));
  if (claimed) return { error: "Another team has this domain." };
  const existing = teamProvider(db, teamId);
  if (existing?.status === "active")
    return {
      error: "Single sign-on is on. Remove it first to set it up again.",
    };

  const providerId = providerIdFor(teamId);
  const sp = serviceProviderValues(providerId);
  let body: Record<string, unknown>;
  let certExpiresAt: Date | null = null;
  try {
    if (input.kind === "oidc") {
      if (!input.clientId.trim() || !input.clientSecret.trim())
        return { error: "Enter the client ID and secret." };
      const endpoints = await discoverOidc(input.issuer.trim());
      body = {
        providerId,
        issuer: endpoints.issuer,
        domain,
        organizationId: teamId,
        oidcConfig: {
          clientId: input.clientId.trim(),
          clientSecret: input.clientSecret.trim(),
          authorizationEndpoint: endpoints.authorizationEndpoint,
          tokenEndpoint: endpoints.tokenEndpoint,
          jwksEndpoint: endpoints.jwksEndpoint,
          userInfoEndpoint: endpoints.userInfoEndpoint,
          skipDiscovery: true,
          scopes: ["openid", "email", "profile"],
          pkce: true,
        },
      };
    } else {
      const xml = input.metadataXml?.trim()
        ? input.metadataXml.trim()
        : input.metadataUrl?.trim()
          ? await fetchIdpDocument(input.metadataUrl.trim())
          : "";
      if (!xml) return { error: "Give the metadata address or file." };
      const read = readSamlMetadata(xml);
      if (!read)
        return {
          error:
            "That metadata has no https sign-in address, or its certificate does not read.",
        };
      certExpiresAt = read.certExpiresAt;
      body = {
        providerId,
        issuer: sp.entityId,
        domain,
        organizationId: teamId,
        samlConfig: {
          entryPoint: read.ssoUrl,
          callbackUrl: sp.acsUrl,
          audience: sp.entityId,
          idpMetadata: { metadata: xml },
          spMetadata: { entityID: sp.entityId },
          wantAssertionsSigned: true,
          identifierFormat:
            "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
          mapping:
            input.kind === "entra" ? SAML_MAPPING.entra : SAML_MAPPING.default,
        },
      };
    }
    if (existing)
      await auth.api.deleteSSOProvider({ headers, body: { providerId } });
    await auth.api.registerSSOProvider({ headers, body });
  } catch (err) {
    return {
      error: refusal(err, "That did not save. Check the values and try again."),
    };
  }
  db.update(ssoProvider)
    .set({ kind: input.kind, certExpiresAt, certWarnedDays: null })
    .where(eq(ssoProvider.providerId, providerId))
    .run();
  forgetTest(providerId);
  return { ok: true };
}

/** The DNS record that proves the domain, made on first asking. */
export async function domainRecord(
  headers: Headers,
  provider: { providerId: string; domain: string },
): Promise<{ name: string; value: string } | { error: string }> {
  try {
    const { domainVerificationToken } =
      (await auth.api.requestDomainVerification({
        headers,
        body: { providerId: provider.providerId },
      })) as { domainVerificationToken: string };
    return {
      name: `_statoss-sso-${provider.providerId}.${domainsOf(provider)[0]}`,
      value: domainVerificationToken,
    };
  } catch (err) {
    return { error: refusal(err, "The record could not be made. Try again.") };
  }
}

/** Looks the record up in DNS; on success the domain is proven. */
export async function checkDomain(
  headers: Headers,
  providerId: string,
): Promise<Result> {
  try {
    await auth.api.verifyDomain({ headers, body: { providerId } });
    return { ok: true };
  } catch (err) {
    if (
      isAPIError(err) &&
      (err.body as { code?: string } | undefined)?.code ===
        "DOMAIN_VERIFICATION_FAILED"
    )
      return {
        error: "The record is not there yet. DNS can take a few minutes.",
      };
    return { error: refusal(err, "The check did not go through. Try again.") };
  }
}

/** Removes the team's connection; its people keep their accounts. */
export async function removeConnection(
  headers: Headers,
  providerId: string,
): Promise<Result> {
  try {
    await auth.api.deleteSSOProvider({ headers, body: { providerId } });
    forgetTest(providerId);
    return { ok: true };
  } catch (err) {
    return { error: refusal(err, "It could not be removed. Try again.") };
  }
}

/**
 * New metadata for a live SAML connection, such as after the identity
 * provider's certificate is renewed. It stays on throughout.
 */
export async function replaceMetadata(
  headers: Headers,
  providerId: string,
  source: { metadataUrl?: string; metadataXml?: string },
): Promise<Result> {
  try {
    const xml = source.metadataXml?.trim()
      ? source.metadataXml.trim()
      : source.metadataUrl?.trim()
        ? await fetchIdpDocument(source.metadataUrl.trim())
        : "";
    if (!xml) return { error: "Give the metadata address or file." };
    const read = readSamlMetadata(xml);
    if (!read)
      return {
        error:
          "That metadata has no https sign-in address, or its certificate does not read.",
      };
    await auth.api.updateSSOProvider({
      headers,
      body: {
        providerId,
        samlConfig: { entryPoint: read.ssoUrl, idpMetadata: { metadata: xml } },
      },
    });
    getDrizzle()
      .update(ssoProvider)
      .set({ certExpiresAt: read.certExpiresAt, certWarnedDays: null })
      .where(eq(ssoProvider.providerId, providerId))
      .run();
    return { ok: true };
  } catch (err) {
    return { error: refusal(err, "That did not save. Try again.") };
  }
}
