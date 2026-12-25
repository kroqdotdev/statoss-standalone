import { request } from "node:https";
import type { LookupFunction } from "node:net";
import { resolvePublicUrl } from "./net";

/*
 * Reads an OAuth client's metadata document: the https address that is its
 * client_id (draft-ietf-oauth-client-id-metadata-document). The address is
 * typed by whoever runs the client, so it goes through the same guard as
 * checks: https only, the name resolved once and refused when any address
 * is private and this server refuses those (src/lib/net.ts), the
 * connection made to the address that was checked, no redirects, five
 * seconds and 5 KB at most (the draft's recommended limit).
 */

const TIMEOUT_MS = 5_000;
export const CLIENT_DOCUMENT_MAX_BYTES = 5 * 1024;

export class ClientDocumentError extends Error {}

/** The document and how long it may be kept, from its Cache-Control. */
export interface ClientDocument {
  body: string;
  /** Seconds from max-age; null when the answer says nothing; 0 for no-store. */
  maxAge: number | null;
}

export type FetchClientDocument = (url: string) => Promise<ClientDocument>;

/** The max-age a Cache-Control allows, 0 for no-store or no-cache, null when silent. */
export function cacheSeconds(header: string | undefined): number | null {
  if (!header) return null;
  const value = header.toLowerCase();
  if (/(^|,)\s*(no-store|no-cache)\s*(,|$)/.test(value)) return 0;
  const match = /(^|,)\s*max-age\s*=\s*"?(\d+)"?/.exec(value);
  return match ? Number(match[2]) : null;
}

export const fetchClientDocument: FetchClientDocument = async (url) => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ClientDocumentError("The client_id is not an address.");
  }
  if (parsed.protocol !== "https:")
    throw new ClientDocumentError("The client_id has to use https.");
  let lookup: Awaited<ReturnType<typeof resolvePublicUrl>>;
  try {
    lookup = await resolvePublicUrl(parsed.toString());
  } catch {
    throw new ClientDocumentError("The client_id is on a private network.");
  }
  return new Promise<ClientDocument>((resolve, reject) => {
    // The socket's timeout counts idle time only; a server that drips a
    // byte at a time is stopped by this one.
    const deadline = setTimeout(() => {
      req.destroy();
      reject(new ClientDocumentError("The client's document took too long."));
    }, TIMEOUT_MS);
    const done = () => clearTimeout(deadline);
    const req = request(
      parsed,
      {
        lookup: lookup as LookupFunction | undefined,
        timeout: TIMEOUT_MS,
        headers: { accept: "application/json" },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          done();
          res.resume();
          reject(
            new ClientDocumentError(
              `The client's document answered ${status}.`,
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > CLIENT_DOCUMENT_MAX_BYTES) {
            done();
            req.destroy();
            reject(
              new ClientDocumentError("The client's document is too large."),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          done();
          resolve({
            body: Buffer.concat(chunks).toString("utf8"),
            maxAge: cacheSeconds(
              typeof res.headers["cache-control"] === "string"
                ? res.headers["cache-control"]
                : undefined,
            ),
          });
        });
        res.on("error", () => {
          done();
          reject(
            new ClientDocumentError("The client's document did not load."),
          );
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => {
      done();
      reject(new ClientDocumentError("The client's document did not load."));
    });
    req.end();
  });
};
