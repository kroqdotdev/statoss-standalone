import { ingestHost } from "@/lib/apps";
import { env } from "@/lib/env";

/**
 * This server's own address, for the examples in the docs: the docs are
 * served by every installation, so they name the one they are read on.
 */
export function docsBase(): string {
  return env.appUrl.replace(/\/+$/, "");
}

/** Its host, with the port when it has one. */
export function docsHost(): string {
  return new URL(docsBase()).host;
}

/** Where apps send errors and logs, as a DSN names it. */
export function docsIngestHost(): string {
  return ingestHost();
}
