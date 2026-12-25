// Where a check may connect. ALLOW_PRIVATE_TARGETS=1 allows private
// addresses (10.x, 192.168.x, localhost and the like), =0 refuses them.
// Unset, the program that runs the check decides through
// setPrivateDefault: the app allows them while its sign-up is by invite
// and refuses them while it is open to strangers, and a prober follows
// what its server sends with its jobs. Until one is set they are refused.
// A cloud's metadata address, which hands out the machine's credentials,
// is refused either way unless ALLOW_METADATA_TARGETS=1. Shared by the app
// and the prober; no imports beyond Node.

import { promises as dns } from "node:dns";
import { isIP } from "node:net";

/**
 * Loopback, private, link-local, carrier-grade NAT, multicast and the
 * unspecified address, in both families, and an IPv4 one inside an IPv6
 * address.
 * @param {string} ip
 */
export function isPrivateAddress(ip) {
  const v4 = embeddedV4(ip);
  if (v4) {
    const [a, b] = v4;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const lower = ip.toLowerCase();
  return (
    lower === "::" ||
    lower === "::1" ||
    /^f[cd]/.test(lower) ||
    /^fe[89ab]/.test(lower) ||
    lower.startsWith("::ffff:")
  );
}

/**
 * A cloud's instance metadata service: link-local IPv4 (169.254.169.254
 * on most clouds, 169.254.170.2 for containers on AWS), Alibaba's
 * 100.100.100.200, and AWS's IPv6 address, in every form a URL can carry.
 * @param {string} ip
 */
export function isMetadataAddress(ip) {
  const v4 = embeddedV4(ip);
  if (v4) {
    const [a, b, c, d] = v4;
    return (
      (a === 169 && b === 254) ||
      (a === 100 && b === 100 && c === 100 && d === 200)
    );
  }
  const lower = ip.toLowerCase();
  return lower === "fd00:ec2::254" || lower === "fd00:ec2::23";
}

/**
 * The IPv4 address in an address, as four numbers: a plain one, one mapped
 * into IPv6 (::ffff:169.254.169.254, which a URL turns into
 * ::ffff:a9fe:a9fe), or one behind NAT64 (64:ff9b::). Null otherwise.
 * @param {string} ip
 * @returns {number[] | null}
 */
function embeddedV4(ip) {
  const dotted = ip.match(
    /^(?:(?:::ffff:|64:ff9b::))?(\d+)\.(\d+)\.(\d+)\.(\d+)$/i,
  );
  if (dotted) return dotted.slice(1).map(Number);
  const hex = ip.match(
    /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i,
  );
  if (!hex) return null;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255];
}

/** Names that lead to a metadata service whatever they resolve to. */
const METADATA_NAMES = new Set(["metadata.google.internal", "metadata"]);

/**
 * @typedef {{ __statossPrivateDefault?: () => boolean }} NetGlobals
 */
const netGlobals = /** @type {NetGlobals} */ (globalThis);

/**
 * Says whether private addresses are allowed while ALLOW_PRIVATE_TARGETS
 * is unset. The function is asked at every check, so a setting that
 * changes takes effect at once. Kept on globalThis, so every copy of this
 * module a bundler makes sees the same answer.
 * @param {(() => boolean) | null} decide Null forgets it (for tests).
 */
export function setPrivateDefault(decide) {
  netGlobals.__statossPrivateDefault = decide ?? undefined;
}

/**
 * For a prober: private addresses follow what its server sends with its
 * jobs, and stay refused until it has sent something. Returns what to call
 * with the server's `privateTargets`; anything but true or false (an older
 * server says nothing) changes nothing.
 * @returns {(said: unknown) => void}
 */
export function followServer() {
  let allowed = false;
  setPrivateDefault(() => allowed);
  return (said) => {
    if (typeof said === "boolean") allowed = said;
  };
}

/**
 * Private addresses: ALLOW_PRIVATE_TARGETS=1 allows them, =0 refuses
 * them, and unset the default set with setPrivateDefault decides; with
 * none set they are refused.
 */
export function privateTargetsAllowed() {
  const given = process.env.ALLOW_PRIVATE_TARGETS?.trim();
  if (given === "1") return true;
  if (given === "0") return false;
  try {
    return netGlobals.__statossPrivateDefault?.() === true;
  } catch {
    return false;
  }
}

/** Metadata addresses are refused unless ALLOW_METADATA_TARGETS=1. */
export function metadataTargetsAllowed() {
  return process.env.ALLOW_METADATA_TARGETS === "1";
}

/** The error a refused target produces; the page shows it as "Private address". */
export const PRIVATE_TARGET = "private address";

/**
 * Resolves a hostname the way a connection would and throws when any of
 * its addresses is private. A hostname that does not resolve is left for
 * the check itself to report.
 * @param {string} host
 */
export async function assertPublicHost(host, timeoutMs = 5000) {
  if (privateTargetsAllowed() && metadataTargetsAllowed()) return;
  await resolvePublicHost(host, timeoutMs);
}

/** @param {string} url */
export async function assertPublicUrl(url) {
  if (privateTargetsAllowed() && metadataTargetsAllowed()) return;
  await resolvePublicUrl(url);
}

/**
 * @typedef {import("node:dns").LookupAddress} LookupAddress
 * @typedef {{ addresses: LookupAddress[] } | { error: Error }} Resolved
 * @typedef {(
 *   hostname: string,
 *   options: { family?: number | string, all?: boolean },
 *   callback: (
 *     err: Error | null,
 *     address?: string | LookupAddress[],
 *     family?: number,
 *   ) => void,
 * ) => void} Lookup
 */

/**
 * Resolves a hostname once, refuses it when any of its addresses is
 * private, and returns a lookup that hands the connection the same answer.
 * Asking the resolver again at connect time costs a second round trip and
 * could return an address the guard never saw. A name that does not
 * resolve gets a lookup that fails with the resolver's reason, so the
 * check reports it as before. An IP literal needs no lookup.
 * @param {string} host
 * @returns {Promise<Lookup | undefined>}
 */
export async function resolvePublicHost(host, timeoutMs = 5000) {
  const guarded = !privateTargetsAllowed();
  const metadata = !metadataTargetsAllowed();
  /** @param {string} ip */
  const refused = (ip) =>
    (guarded && isPrivateAddress(ip)) || (metadata && isMetadataAddress(ip));
  const bare = host.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (guarded && (bare === "localhost" || bare.endsWith(".localhost")))
    throw privateError();
  if (metadata && METADATA_NAMES.has(bare.toLowerCase())) throw privateError();
  if (isIP(bare)) {
    if (refused(bare)) throw privateError();
    return undefined;
  }
  const resolved = await lookupWithin(bare, timeoutMs);
  if (
    "addresses" in resolved &&
    resolved.addresses.some((a) => refused(a.address))
  )
    throw privateError();
  return pinnedLookup(resolved);
}

/**
 * The same for a URL's host. A string that is not a URL passes, and the
 * fetch that follows says why it cannot be fetched.
 * @param {string} url
 * @returns {Promise<Lookup | undefined>}
 */
export async function resolvePublicUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  return resolvePublicHost(parsed.hostname);
}

/**
 * The addresses a name resolves to, or the reason it does not. A stalled
 * resolver must not hold the check past its own timeout, so after
 * `timeoutMs` it counts as a failed lookup.
 * @param {string} host
 * @param {number} timeoutMs
 * @returns {Promise<Resolved>}
 */
function lookupWithin(host, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(
      () => resolve({ error: lookupError(host, "EAI_AGAIN") }),
      timeoutMs,
    );
    dns
      .lookup(host, { all: true })
      .then((addresses) => resolve({ addresses }))
      .catch((error) => resolve({ error }))
      .finally(() => clearTimeout(timer));
  });
}

/**
 * A lookup for net and tls connections that answers from an earlier
 * result instead of asking the resolver again.
 * @param {Resolved} resolved
 * @returns {Lookup}
 */
export function pinnedLookup(resolved) {
  return (hostname, options, callback) => {
    if ("error" in resolved) return callback(resolved.error);
    const family =
      options.family === 4 || options.family === "IPv4"
        ? 4
        : options.family === 6 || options.family === "IPv6"
          ? 6
          : 0;
    const addresses = family
      ? resolved.addresses.filter((a) => a.family === family)
      : resolved.addresses;
    if (addresses.length === 0)
      return callback(lookupError(hostname, "ENOTFOUND"));
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  };
}

/**
 * @param {string} hostname
 * @param {string} code
 */
function lookupError(hostname, code) {
  const err = new Error(`getaddrinfo ${code} ${hostname}`);
  Object.assign(err, { code, hostname, syscall: "getaddrinfo" });
  return err;
}

function privateError() {
  const err = new Error(PRIVATE_TARGET);
  /** @type {{ code?: string }} */ (err).code = "EPRIVATE";
  return err;
}
