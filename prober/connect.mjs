// How a check opens its connection. A site can answer on several
// addresses, IPv6 and IPv4; Node's own fallback gives each address a
// quarter second and then drops it for the next, so a far site whose
// round trip is longer than that never connects on its first address and
// reads a quarter second slower for each one it has. Here the attempts
// race instead, as RFC 8305 has it: the next address starts after a
// quarter second without the earlier one being dropped, the families take
// turns, and the first connection wins. No imports beyond Node, since the
// prober runs this with nothing else.

import { createConnection, isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";

/** How long an attempt runs alone before the next address starts. */
export const ATTEMPT_DELAY_MS = 250;

/**
 * @typedef {{ address: string, family: number }} Address
 * @typedef {object} Raced
 * @property {import("node:net").Socket} socket Connected.
 * @property {string} address The address that answered first.
 * @property {number} family
 * @property {number} connectMs From the first attempt to the connection.
 */

/** Milliseconds since `start` on the monotonic clock, whole and never negative. */
export function since(start) {
  return Math.max(0, Math.round(performance.now() - start));
}

/**
 * The addresses in the order they are tried: the first as the resolver
 * gave it, then the families taking turns, each in its own order.
 * @param {Address[]} addresses
 * @returns {Address[]}
 */
export function interleave(addresses) {
  if (addresses.length < 2) return addresses.slice();
  const first = addresses[0].family;
  const same = addresses.filter((a) => a.family === first);
  const other = addresses.filter((a) => a.family !== first);
  /** @type {Address[]} */
  const out = [];
  for (let i = 0; i < Math.max(same.length, other.length); i++) {
    if (i < same.length) out.push(same[i]);
    if (i < other.length) out.push(other[i]);
  }
  return out;
}

/**
 * Connects to the first of `addresses` to answer. An attempt that fails
 * starts the next at once; one that is still waiting after
 * `attemptDelayMs` keeps waiting while the next starts beside it. The
 * losers are closed. Rejects with the last attempt's error when every
 * address fails, or with a timeout after `timeoutMs`.
 * @param {Address[]} addresses
 * @param {number} port
 * @param {{ timeoutMs: number, attemptDelayMs?: number, dial?: (target: Address, port: number) => import("node:net").Socket }} options
 *   `dial` opens one attempt; tests stand in for the network with it.
 * @returns {Promise<Raced>}
 */
export function raceConnect(addresses, port, options) {
  const order = interleave(addresses);
  const delay = options.attemptDelayMs ?? ATTEMPT_DELAY_MS;
  const dial =
    options.dial ??
    ((target, targetPort) =>
      createConnection({
        host: target.address,
        port: targetPort,
        family: target.family,
      }));
  const start = performance.now();
  return new Promise((resolve, reject) => {
    if (order.length === 0) {
      reject(codedError("no addresses", "ENOTFOUND"));
      return;
    }
    /** @type {Set<import("node:net").Socket>} */
    const attempts = new Set();
    let next = 0;
    let failed = 0;
    let done = false;
    /** @type {Error | null} */
    let lastError = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let stagger = null;
    const overall = setTimeout(() => {
      finish(null, codedError("connect timeout", "ETIMEDOUT"));
    }, options.timeoutMs);

    /**
     * @param {Raced | null} won
     * @param {Error | null} err
     */
    const finish = (won, err) => {
      if (done) return;
      done = true;
      clearTimeout(overall);
      if (stagger) clearTimeout(stagger);
      for (const socket of attempts)
        if (!won || socket !== won.socket) socket.destroy();
      attempts.clear();
      if (won) resolve(won);
      else reject(err ?? codedError("connect failed", "ECONNREFUSED"));
    };

    const startNext = () => {
      if (done || next >= order.length) return;
      if (stagger) clearTimeout(stagger);
      stagger = null;
      const target = order[next++];
      const socket = dial(target, port);
      attempts.add(socket);
      /** @param {Error} err */
      const onError = (err) => {
        attempts.delete(socket);
        socket.destroy();
        if (done) return;
        lastError = err;
        failed++;
        if (failed >= order.length) finish(null, lastError);
        // A failure hands its turn to the next address at once.
        else startNext();
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        attempts.delete(socket);
        socket.removeListener("error", onError);
        // Until the caller takes the socket over, an error must not throw.
        socket.on("error", () => {});
        finish(
          {
            socket,
            address: target.address,
            family: target.family,
            connectMs: since(start),
          },
          null,
        );
      });
      if (next < order.length) stagger = setTimeout(startNext, delay);
    };

    startNext();
  });
}

/**
 * @typedef {object} ConnectTiming
 * @property {number} dnsMs Lookups the connector had to make itself.
 * @property {number | null} connectMs
 * @property {number | null} tlsMs
 * @property {string | null} address The address of the latest connection.
 */

/**
 * An undici connector that races the addresses `addressesFor` gives a
 * hostname and adds TLS on the winner. Each new connection adds its
 * connect and TLS time to `timing`, so a check across redirect hops sums
 * them, and records the address it reached.
 * @param {(hostname: string) => Promise<Address[]>} addressesFor
 * @param {ConnectTiming} timing
 * @param {number} timeoutMs
 */
export function racingConnector(addressesFor, timing, timeoutMs) {
  /**
   * @param {{ hostname: string, host?: string, protocol: string, port: string | number, servername?: string | null }} opts
   * @param {(err: Error | null, socket?: import("node:net").Socket) => void} callback
   */
  return (opts, callback) => {
    const hostname = opts.hostname.replace(/^\[|\]$/g, "");
    const https = opts.protocol === "https:";
    const port = Number(opts.port) || (https ? 443 : 80);
    addressesFor(hostname)
      .then((addresses) => raceConnect(addresses, port, { timeoutMs }))
      .then(({ socket, address, connectMs }) => {
        timing.connectMs = (timing.connectMs ?? 0) + connectMs;
        timing.address = address;
        socket.setNoDelay(true);
        if (!https) {
          callback(null, socket);
          return;
        }
        const tlsStart = performance.now();
        const servername =
          opts.servername || (isIP(hostname) ? undefined : hostname);
        const secure = tlsConnect({
          socket,
          host: hostname,
          ...(servername ? { servername } : {}),
          ALPNProtocols: ["http/1.1"],
        });
        const onError = (/** @type {Error} */ err) => {
          secure.destroy();
          callback(err);
        };
        secure.once("error", onError);
        secure.once("secureConnect", () => {
          secure.removeListener("error", onError);
          timing.tlsMs = (timing.tlsMs ?? 0) + since(tlsStart);
          callback(null, secure);
        });
      })
      .catch((err) => callback(err));
  };
}

/**
 * @param {string} message
 * @param {string} code
 */
function codedError(message, code) {
  const err = new Error(message);
  /** @type {{ code?: string }} */ (err).code = code;
  return err;
}
