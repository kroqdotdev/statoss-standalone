import { BlockList, isIP } from "node:net";
import { env } from "./env";

/**
 * Cloudflare's published ranges. A reverse proxy in front of this server
 * writes the address it saw at the right end of X-Forwarded-For; when that
 * is Cloudflare's edge, the visitor is the entry before it. Other proxies
 * further out are named in TRUSTED_PROXIES.
 */
export const CLOUDFLARE_RANGES = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

/** The ranges whose own entries in the chain are skipped. */
export function trustedProxies(): string[] {
  return [...CLOUDFLARE_RANGES, ...env.trustedProxies];
}

const trusted = new BlockList();
for (const range of trustedProxies()) {
  const [address, prefix] = range.split("/");
  const family = isIP(address);
  if (family === 0) {
    console.warn(
      `[start] TRUSTED_PROXIES: ${range} is not an address or range`,
    );
    continue;
  }
  trusted.addSubnet(
    address,
    Number(prefix ?? (family === 6 ? 128 : 32)),
    family === 6 ? "ipv6" : "ipv4",
  );
}

/** Whether an address is a proxy in front of this server. */
function isTrusted(ip: string): boolean {
  const family = isIP(ip);
  return family !== 0 && trusted.check(ip, family === 6 ? "ipv6" : "ipv4");
}

/**
 * The address Cloudflare saw the request come from, or null. Caddy appends
 * the peer to X-Forwarded-For: Cloudflare's edge, after the address
 * Cloudflare saw. Only that one hop is stripped; whatever is left of it the
 * client wrote, so a request that reached Cloudflare from one of
 * Cloudflare's own addresses (a Worker) counts as that address. For what
 * is recorded or trusted: the audit log, a private page's networks. Null
 * without a proxy in front, since the header is then the visitor's own.
 */
export function edgeClientAddress(from: Headers): string | null {
  if (!env.trustProxy) return null;
  const chain = (from.get("x-forwarded-for") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const last = chain.at(-1);
  if (!last) return null;
  const address =
    chain.length > 1 && isTrusted(last) ? chain[chain.length - 2] : last;
  return isIP(address) ? address : null;
}

/**
 * The visitor's address as far as a rate limit needs it: the rightmost
 * entry of X-Forwarded-For that is not Cloudflare's edge. Never proof of
 * anything, only a way to keep one visitor's tries apart from another's.
 * Headers a client can set itself (cf-connecting-ip, x-real-ip) are not
 * read: a direct hit on the box could forge them.
 */
export function visitorAddress(request: Request): string {
  const chain = (request.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  for (let i = chain.length - 1; i >= 0; i--)
    if (!isTrusted(chain[i])) return chain[i];
  return "unknown";
}

/**
 * The visitor as a rate limit counts them. Anyone with IPv6 holds at least
 * a /64 and can pick a new address in it at will, so an IPv6 visitor is
 * their /64; an IPv4-mapped address is the IPv4 address.
 */
export function visitorKey(request: Request): string {
  const address = visitorAddress(request);
  if (isIP(address) !== 6) return address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1];
  const bare = address.split("%")[0];
  const [head, tail] = bare.split("::");
  const groups = (part: string | undefined) =>
    part
      ? part.split(":").flatMap((g) => (g.includes(".") ? ["0", "0"] : [g]))
      : [];
  const left = groups(head);
  const right = groups(tail);
  const full =
    tail === undefined
      ? left
      : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return `${full
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(":")}::/64`;
}
