import { authorizationServerMetadata } from "@/lib/oauth";
import { metadataJson, preflight } from "@/lib/oauth-http";

export const dynamic = "force-dynamic";

/**
 * The OAuth authorization server's metadata (RFC 8414). Public: a client
 * reads it before anyone signs in.
 */
export function GET() {
  return metadataJson(authorizationServerMetadata());
}

export const OPTIONS = preflight;
