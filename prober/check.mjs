// One check. This file is plain JavaScript because it runs in two places:
// inside the app (through src/lib/checker.ts) and on the second location,
// where prober.mjs runs it with nothing but Node.
//
// Every kind of check returns the same shape, so the scheduler, the strip
// and the alerts never care which kind ran.

import { spawn } from "node:child_process";
import os from "node:os";
import { promises as dns } from "node:dns";
import { isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";
import {
  DEFAULT_CERTIFICATE_WARN_DAYS,
  DEFAULT_DOMAIN_WARN_DAYS,
  DEFAULT_TIMEOUT_MS,
  USER_AGENT,
} from "./constants.mjs";
import { undiciAgent } from "./agent.mjs";
import { raceConnect, racingConnector, since } from "./connect.mjs";
import { PRIVATE_TARGET, resolvePublicHost, resolvePublicUrl } from "./net.mjs";

export {
  DEFAULT_CERTIFICATE_WARN_DAYS,
  DEFAULT_DOMAIN_WARN_DAYS,
  DEFAULT_TIMEOUT_MS,
  DNS_TYPES,
} from "./constants.mjs";

/**
 * @typedef {"http" | "tcp" | "dns" | "ping" | "certificate" | "domain"} RemoteCheckType
 */

/**
 * @typedef {object} CheckSpec
 * @property {RemoteCheckType} [type] Defaults to http.
 * @property {string} url The URL for http; the hostname or domain otherwise.
 * @property {string} [method] http: defaults to GET.
 * @property {Record<string, string>} [headers] http.
 * @property {string | null} [body] http: sent as-is with methods that take one.
 * @property {number | null} [expectStatus] http: exact status to pass on. Null means any 2xx.
 * @property {string | null} [keyword] http: text the body must contain, or must not. tcp: text the server's greeting must contain.
 * @property {"present" | "absent"} [keywordMode]
 * @property {number | null} [port] tcp and certificate.
 * @property {string | null} [dnsType] dns: A, AAAA, CNAME, MX, TXT or NS.
 * @property {string | null} [dnsExpect] dns: text an answer must contain.
 * @property {number | null} [warnDays] certificate and domain: fail this close to expiry.
 * @property {"smtp" | null} [starttls] certificate: speak SMTP and ask for STARTTLS before the handshake.
 * @property {number} [timeoutMs]
 * @property {string} [userAgent] http: what the check calls itself, unless the monitor's headers say. Unset: USER_AGENT.
 */

/**
 * Where a reading's time went. Each part is null where the check has no
 * such step, or did not get that far. A check across redirect hops adds
 * up its lookups and the connections it had to open.
 * @typedef {object} CheckTiming
 * @property {number | null} dnsMs Looking the host up.
 * @property {number | null} connectMs Opening the TCP connection, the address race included.
 * @property {number | null} tlsMs The TLS handshake.
 * @property {number | null} firstByteMs http: the rest, until the response headers.
 */

/**
 * @typedef {object} CheckOutcome
 * @property {boolean} ok
 * @property {number | null} statusCode
 * @property {number} latencyMs Time to the response headers, the connection, or the answer.
 * @property {string | null} error
 * @property {number | null} [expiresAt] certificate and domain: when it expires, in ms, whenever it was read.
 * @property {CheckTiming | null} [timing] http, tcp and certificate; null for the other types.
 * @property {string | null} [address] The address the check connected to, where it connected.
 */

/** Bodies are read up to this much when a keyword is set. */
const MAX_BODY_BYTES = 1024 * 1024;
/** Redirect hops followed before the check gives up. */
const MAX_REDIRECTS = 5;
/** A redirect's body is read up to this much, so its connection carries the next hop. */
const MAX_REDIRECT_BODY_BYTES = 64 * 1024;
/**
 * How long a redirect's body may take to arrive. A browser follows at
 * once and drains on the side; one whose body stalls is dropped after
 * this, and the next hop opens its own connection.
 */
const REDIRECT_DRAIN_MS = 250;
const DAY_MS = 24 * 60 * 60 * 1000;

/** @param {unknown} err */
function isPrivateTarget(err) {
  return err instanceof Error && err.message === PRIVATE_TARGET;
}

/**
 * @typedef {object} PinnedConnections
 * @property {object} dispatcher Passed to fetch; connects to the pinned addresses.
 * @property {Map<string, import("./net.mjs").Lookup>} pins The guard's answer per hostname.
 * @property {import("./connect.mjs").ConnectTiming} timing What its lookups and connections took.
 * @property {() => Promise<void>} close
 */

/**
 * Every address a lookup gives for a host.
 * @param {import("./net.mjs").Lookup} lookup
 * @param {string} host
 * @returns {Promise<import("./connect.mjs").Address[]>}
 */
function allAddresses(lookup, host) {
  return new Promise((resolve, reject) =>
    lookup(host, { all: true }, (err, addresses) =>
      err
        ? reject(err)
        : resolve(
            /** @type {import("./connect.mjs").Address[]} */ (addresses ?? []),
          ),
    ),
  );
}

/**
 * A fetch dispatcher for one check whose connections go to the addresses
 * the guard resolved, host by host, so each hop is resolved once, and
 * race those addresses (connect.mjs). Where Node's fetch has no Agent to
 * copy, the check connects the ordinary way and resolves twice.
 * @param {number} timeoutMs
 * @returns {PinnedConnections | null}
 */
function pinnedConnections(timeoutMs) {
  /** @type {PinnedConnections["pins"]} */
  const pins = new Map();
  /** @type {PinnedConnections["timing"]} */
  const timing = { dnsMs: 0, connectMs: null, tlsMs: null, address: null };
  /** @param {string} hostname */
  const addressesFor = async (hostname) => {
    const family = isIP(hostname);
    // A literal was checked by the guard when its hop was fetched.
    if (family) return [{ address: hostname, family }];
    let lookup = pins.get(hostname);
    if (!lookup) {
      // Not pinned by the hop that asked for it: resolved and guarded
      // here, as strictly, never asked of the resolver unguarded.
      const start = performance.now();
      lookup = await resolvePublicHost(hostname).finally(() => {
        timing.dnsMs += since(start);
      });
      if (!lookup) return [];
    }
    return allAddresses(lookup, hostname);
  };
  const agent = undiciAgent({
    connect: racingConnector(addressesFor, timing, timeoutMs),
  });
  if (agent === null) return null;
  return {
    dispatcher: agent,
    pins,
    timing,
    close: () => agent.close().catch(() => {}),
  };
}

/** The hostname of a URL, or null for a string that is not one. @param {string} url */
function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * Reads a redirect's body to its end and drops it, as a browser does, so
 * its connection is free for the next hop. A cancelled body takes the
 * connection down with it, and the next hop to the same host paid a new
 * connection and handshake that a browser does not. A body over the limit,
 * or one that has not ended within REDIRECT_DRAIN_MS, is cancelled after
 * all.
 * @param {Response} res
 */
async function discardBody(res) {
  if (!res.body) return;
  const reader = res.body.getReader();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), REDIRECT_DRAIN_MS);
  });
  let bytes = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), late]);
      if (next === null) break;
      const { done, value } =
        /** @type {ReadableStreamReadResult<Uint8Array>} */ (next);
      if (done) {
        // The connection goes back to the pool a turn of the event loop
        // after the body ends; a hop sent sooner opens another.
        await new Promise((resolve) => setImmediate(resolve));
        return;
      }
      bytes += value.byteLength;
      if (bytes > MAX_REDIRECT_BODY_BYTES) break;
    }
    void reader.cancel().catch(() => {});
  } catch {
    // A broken connection: the next hop opens its own, or times out.
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches, following redirects by hand so that every hop is checked
 * against the private-address guard, not only the first URL. Each host is
 * looked up once, and a hop to a host already reached goes over the same
 * connection, as in a browser. The time spent looking hosts up is added to
 * `lookups.dnsMs`.
 * @param {string} url
 * @param {RequestInit & { method: string }} init
 * @param {boolean} follow
 * @param {PinnedConnections | null} connections
 * @param {{ dnsMs: number }} lookups
 */
async function fetchChecked(url, init, follow, connections, lookups) {
  let target = url;
  let method = init.method;
  let body = init.body;
  let headers = new Headers(init.headers);
  for (let hop = 0; ; hop++) {
    const hostname = hostnameOf(target);
    // A host an earlier hop reached was guarded then, with this answer.
    if (!(connections && hostname !== null && connections.pins.has(hostname))) {
      const lookupStart = performance.now();
      const lookup = await resolvePublicUrl(target).finally(() => {
        lookups.dnsMs += since(lookupStart);
      });
      if (connections && lookup && hostname !== null)
        connections.pins.set(hostname, lookup);
    }
    const res = await fetch(target, {
      ...init,
      headers,
      method,
      body,
      redirect: "manual",
      ...(connections ? { dispatcher: connections.dispatcher } : {}),
    });
    const location = res.headers.get("location");
    const redirect =
      follow &&
      location !== null &&
      [301, 302, 303, 307, 308].includes(res.status);
    if (!redirect) return res;
    if (hop >= MAX_REDIRECTS) {
      void res.body?.cancel().catch(() => {});
      throw new Error("too many redirects");
    }
    await discardBody(res);
    // Out of time while the body came: no lookup for the next hop.
    if (init.signal?.aborted) throw init.signal.reason;
    const next = new URL(location, target);
    // Credentials the owner typed for one host must not follow a redirect
    // to another, the way a browser's fetch drops them.
    if (next.origin !== new URL(target).origin) {
      headers = new Headers(headers);
      for (const name of ["authorization", "proxy-authorization", "cookie"])
        headers.delete(name);
    }
    target = next.toString();
    // The same rules a browser follows: a 303, and a 301 or 302 on a
    // POST, continue as a GET without the body; a HEAD stays a HEAD.
    if (
      (res.status === 303 && method !== "HEAD") ||
      ((res.status === 301 || res.status === 302) && method === "POST")
    ) {
      method = "GET";
      body = undefined;
    }
  }
}

/**
 * Node's fetch reports network failures as a bare "fetch failed" and hides
 * the reason in `cause`. Append the cause's code so the page can say why.
 * @param {unknown} err
 */
function describeFailure(err) {
  if (!(err instanceof Error)) return String(err);
  const cause = /** @type {{ cause?: unknown }} */ (err).cause;
  const code =
    cause instanceof Error
      ? /** @type {{ code?: unknown }} */ (cause.code ?? cause.message)
      : undefined;
  return typeof code === "string" && code.length > 0
    ? `${err.message} (${code})`
    : err.message;
}

/** The code on a socket or DNS error, or its message. @param {unknown} err */
function errorCode(err) {
  if (err instanceof Error) {
    const code = /** @type {{ code?: unknown }} */ (err).code;
    if (typeof code === "string" && code.length > 0) return code;
    return err.message;
  }
  return String(err);
}

/**
 * Reads at most MAX_BODY_BYTES of the response as text.
 * @param {Response} res
 */
async function readBody(res) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
    if (bytes >= MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  return text + decoder.decode();
}

/**
 * @param {CheckSpec} spec
 * @returns {Promise<CheckOutcome>}
 */
export async function runCheck(spec) {
  switch (spec.type ?? "http") {
    case "tcp":
      return tcpCheck(spec);
    case "dns":
      return untimed(await dnsCheck(spec));
    case "ping":
      return untimed(await pingCheck(spec));
    case "certificate":
      return certificateCheck(spec);
    case "domain":
      return untimed(await domainCheck(spec));
    default:
      return httpCheck(spec);
  }
}

/**
 * A check with no phases to tell apart and no connection of its own to
 * name: a resolver's answer, ping's own round trip, a registry's reply.
 * @param {CheckOutcome} outcome
 * @returns {CheckOutcome}
 */
function untimed(outcome) {
  return { ...outcome, timing: null, address: null };
}

/**
 * @param {CheckSpec} spec
 * @returns {Promise<CheckOutcome>}
 */
async function httpCheck(spec) {
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const method = (spec.method ?? "GET").toUpperCase();
  const expectStatus = spec.expectStatus ?? undefined;
  const expectsRedirect =
    expectStatus !== undefined && expectStatus >= 300 && expectStatus < 400;
  const keyword = spec.keyword ? spec.keyword : null;
  /** @type {Headers} */
  let headers;
  try {
    headers = new Headers(spec.headers ?? {});
  } catch {
    // A value saved before the form refused characters a header cannot carry.
    return {
      ok: false,
      statusCode: null,
      latencyMs: 0,
      error: "a header has characters that cannot be sent",
      timing: noTiming(null),
      address: null,
    };
  }
  // Named, so a site's firewall can tell a check from a script; the
  // monitor's own User-Agent header wins.
  if (!headers.has("user-agent"))
    headers.set("user-agent", spec.userAgent || USER_AGENT);
  const connections = pinnedConnections(timeoutMs);
  const lookups = connections ? connections.timing : { dnsMs: 0 };
  const start = performance.now();
  /**
   * The outcome with where its time went: the time to the headers is
   * whatever the lookups and the new connections did not take.
   * @param {Omit<CheckOutcome, "timing" | "address">} outcome
   * @param {boolean} answered Whether response headers arrived.
   * @returns {CheckOutcome}
   */
  const timed = (outcome, answered) => {
    const connectMs = connections?.timing.connectMs ?? null;
    const tlsMs = connections?.timing.tlsMs ?? null;
    const before = lookups.dnsMs + (connectMs ?? 0) + (tlsMs ?? 0);
    return {
      ...outcome,
      timing: {
        dnsMs: lookups.dnsMs,
        connectMs,
        tlsMs,
        firstByteMs: answered ? Math.max(0, outcome.latencyMs - before) : null,
      },
      address: connections?.timing.address ?? null,
    };
  };
  try {
    const res = await fetchChecked(
      spec.url,
      {
        method,
        headers,
        body:
          spec.body && method !== "GET" && method !== "HEAD"
            ? spec.body
            : undefined,
        // No cache mode: Node's fetch keeps no cache, and "no-store" only
        // adds `cache-control: no-cache` and `pragma: no-cache`, which some
        // caches in front of a site obey and a visitor never sends, so the
        // check read the uncached page. An owner who wants that sets the
        // header on the monitor.
        signal: AbortSignal.timeout(timeoutMs),
      },
      !expectsRedirect,
      connections,
      lookups,
    );
    const latencyMs = since(start);
    const statusOk =
      expectStatus !== undefined
        ? res.status === expectStatus
        : res.status >= 200 && res.status < 300;
    if (!statusOk) {
      void res.body?.cancel().catch(() => {});
      return timed(
        {
          ok: false,
          statusCode: res.status,
          latencyMs,
          error: `unexpected status ${res.status}`,
        },
        true,
      );
    }
    if (keyword === null) {
      // Cancel the body to release the socket back to the keep-alive pool.
      void res.body?.cancel().catch(() => {});
      return timed(
        { ok: true, statusCode: res.status, latencyMs, error: null },
        true,
      );
    }
    const found = (await readBody(res)).includes(keyword);
    const wantFound = (spec.keywordMode ?? "present") === "present";
    if (found === wantFound)
      return timed(
        { ok: true, statusCode: res.status, latencyMs, error: null },
        true,
      );
    return timed(
      {
        ok: false,
        statusCode: res.status,
        latencyMs,
        error: wantFound ? "keyword missing" : "keyword present",
      },
      true,
    );
  } catch (err) {
    const latencyMs = since(start);
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    const message = isTimeout
      ? "timeout"
      : isPrivateTarget(err)
        ? PRIVATE_TARGET
        : describeFailure(err);
    return timed(
      { ok: false, statusCode: null, latencyMs, error: message },
      false,
    );
  } finally {
    void connections?.close();
  }
}

/**
 * @typedef {object} Guarded
 * @property {undefined} [refused]
 * @property {import("./connect.mjs").Address[]} addresses What the connection races.
 * @property {Error | null} lookupError The resolver's reason when the name does not resolve.
 * @property {number} dnsMs
 */

/**
 * The outcome for a target the guard refuses, or the addresses the
 * connection races when it may be connected to, with the time the lookup
 * took. A hostname that does not resolve passes here with the resolver's
 * reason, which the check reports as its own.
 * @param {string} host
 * @param {number} start
 * @returns {Promise<{ refused: CheckOutcome } | Guarded>}
 */
async function guard(host, start) {
  const bare = host.replace(/^\[|\]$/g, "");
  /** @type {import("./net.mjs").Lookup | undefined} */
  let lookup;
  try {
    lookup = await resolvePublicHost(bare);
  } catch (err) {
    return {
      refused: {
        ok: false,
        statusCode: null,
        latencyMs: since(start),
        error: isPrivateTarget(err) ? PRIVATE_TARGET : errorCode(err),
        timing: noTiming(since(start)),
        address: null,
      },
    };
  }
  const family = isIP(bare);
  if (family || !lookup)
    return {
      addresses: family ? [{ address: bare, family }] : [],
      lookupError: null,
      dnsMs: since(start),
    };
  try {
    const addresses = await allAddresses(lookup, bare);
    return { addresses, lookupError: null, dnsMs: since(start) };
  } catch (err) {
    return {
      addresses: [],
      lookupError: err instanceof Error ? err : new Error(String(err)),
      dnsMs: since(start),
    };
  }
}

/**
 * A reading that got no further than the lookup.
 * @param {number | null} dnsMs
 * @returns {CheckTiming}
 */
function noTiming(dnsMs) {
  return { dnsMs, connectMs: null, tlsMs: null, firstByteMs: null };
}

/**
 * What a connection's failure is called: the race's own deadline is a
 * timeout like any other, and everything else goes by its code.
 * @param {unknown} err
 */
function connectFailure(err) {
  const code = errorCode(err);
  return code === "ETIMEDOUT" ? "timeout" : code;
}

/**
 * A server's words as an error can show them: one line, printable
 * characters only, at most `max` of them.
 * @param {string} text
 * @param {number} max
 */
function shown(text, max) {
  return text.replace(/[^\x20-\x7e]/g, "?").slice(0, max);
}

/** What a TCP check reads of a greeting at most, looking for its text. */
const MAX_GREETING_BYTES = 4096;

/**
 * Reads what a server says first, until it contains `text`, the server
 * stops, MAX_GREETING_BYTES have come, or `deadline` (a performance.now()
 * time) passes. Resolves with null when the text came, else with why not.
 * @param {import("node:net").Socket} socket
 * @param {string} text
 * @param {number} deadline
 * @returns {Promise<string | null>}
 */
export function awaitGreeting(socket, text, deadline) {
  return new Promise((resolve) => {
    let said = "";
    let done = false;
    /** @param {string | null} why */
    const end = (why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onEnd);
      socket.removeListener("error", onError);
      resolve(why);
    };
    const lacks = () =>
      said.trim() === ""
        ? "no greeting"
        : `greeting lacks "${text}": ${shown(said.trim().split(/\r?\n/)[0], 80)}`;
    /** @param {Buffer} chunk */
    const onData = (chunk) => {
      said += chunk.toString("latin1");
      if (said.includes(text)) return end(null);
      if (said.length >= MAX_GREETING_BYTES) end(lacks());
    };
    const onEnd = () => end(lacks());
    /** @param {Error} err */
    const onError = (err) => end(errorCode(err));
    const timer = setTimeout(
      () => end(said.trim() === "" ? "timeout" : lacks()),
      Math.max(1, deadline - performance.now()),
    );
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    socket.once("error", onError);
  });
}

/**
 * Opens a TCP connection and closes it again. Passes when the connection
 * is accepted in time and, when the monitor names text, when the server's
 * greeting contains it (SMTP's 220, SSH's SSH-2.0). With text, the
 * response time runs to the greeting.
 * @param {CheckSpec} spec
 * @returns {Promise<CheckOutcome>}
 */
async function tcpCheck(spec) {
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const port = spec.port ?? 0;
  const start = performance.now();
  if (!port)
    return {
      ok: false,
      statusCode: null,
      latencyMs: 0,
      error: "no port",
      timing: null,
      address: null,
    };
  const guarded = await guard(spec.url, start);
  if (guarded.refused) return guarded.refused;
  const { dnsMs } = guarded;
  if (guarded.lookupError)
    return {
      ok: false,
      statusCode: null,
      latencyMs: since(start),
      error: errorCode(guarded.lookupError),
      timing: noTiming(dnsMs),
      address: null,
    };
  try {
    const won = await raceConnect(guarded.addresses, port, { timeoutMs });
    const text = spec.keyword ? spec.keyword : null;
    const why =
      text === null
        ? null
        : await awaitGreeting(won.socket, text, start + timeoutMs);
    won.socket.destroy();
    return {
      ok: why === null,
      statusCode: null,
      latencyMs: since(start),
      error: why,
      timing: { ...noTiming(dnsMs), connectMs: won.connectMs },
      address: won.address,
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: null,
      latencyMs: since(start),
      error: connectFailure(err),
      timing: noTiming(dnsMs),
      address: null,
    };
  }
}

/**
 * Asks the resolver for one record type. Passes when at least one answer
 * comes back, and when an expected value is set, when one answer has it.
 * @param {CheckSpec} spec
 * @returns {Promise<CheckOutcome>}
 */
async function dnsCheck(spec) {
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const type = (spec.dnsType ?? "A").toUpperCase();
  const resolver = new dns.Resolver({ timeout: timeoutMs, tries: 1 });
  const start = performance.now();
  try {
    /** @type {string[]} */
    let answers;
    switch (type) {
      case "MX":
        answers = (await resolver.resolveMx(spec.url)).map((r) => r.exchange);
        break;
      case "TXT":
        answers = (await resolver.resolveTxt(spec.url)).map((r) => r.join(""));
        break;
      case "CNAME":
        answers = await resolver.resolveCname(spec.url);
        break;
      case "NS":
        answers = await resolver.resolveNs(spec.url);
        break;
      case "AAAA":
        answers = await resolver.resolve6(spec.url);
        break;
      default:
        answers = await resolver.resolve4(spec.url);
    }
    const latencyMs = since(start);
    if (answers.length === 0)
      return { ok: false, statusCode: null, latencyMs, error: "no records" };
    const expect = spec.dnsExpect ? spec.dnsExpect.trim().toLowerCase() : "";
    if (expect && !answers.some((a) => a.toLowerCase().includes(expect)))
      return {
        ok: false,
        statusCode: null,
        latencyMs,
        error: "expected record missing",
      };
    return { ok: true, statusCode: null, latencyMs, error: null };
  } catch (err) {
    const code = errorCode(err);
    return {
      ok: false,
      statusCode: null,
      latencyMs: since(start),
      error:
        code === "ETIMEOUT"
          ? "timeout"
          : code === "ENOTFOUND" || code === "ENODATA"
            ? "no records"
            : code,
    };
  }
}

/** Arguments for one echo request with a five-second wait, per platform. */
function pingArgs(host) {
  if (process.platform === "darwin") return ["-c", "1", "-t", "5", host];
  if (process.platform === "win32") return ["-n", "1", "-w", "5000", host];
  return ["-c", "1", "-W", "5", host];
}

/**
 * One ICMP echo through the system's ping command, since Node cannot open
 * raw sockets itself. A box without ping reports that instead of an outage.
 * @param {CheckSpec} spec
 * @returns {Promise<CheckOutcome>}
 */
async function pingCheck(spec) {
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const start = performance.now();
  const { refused } = await guard(spec.url, start);
  if (refused) return refused;
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    /** @param {CheckOutcome} outcome */
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    let child;
    try {
      child = spawn("ping", pingArgs(spec.url), {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      return finish({
        ok: false,
        statusCode: null,
        latencyMs: 0,
        error: `ping unavailable (${errorCode(err)})`,
      });
    }
    const timer = setTimeout(() => {
      child.kill();
      finish({
        ok: false,
        statusCode: null,
        latencyMs: since(start),
        error: "timeout",
      });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.once("error", (err) => {
      clearTimeout(timer);
      finish({
        ok: false,
        statusCode: null,
        latencyMs: 0,
        error:
          errorCode(err) === "ENOENT"
            ? "ping unavailable"
            : `ping unavailable (${errorCode(err)})`,
      });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const elapsed = since(start);
      const match = /time[=<]\s*([\d.]+)\s*ms/i.exec(out);
      const latencyMs = match ? Math.round(Number(match[1])) : elapsed;
      if (code === 0)
        return finish({ ok: true, statusCode: null, latencyMs, error: null });
      // A ping this user may not run (no setuid, no capability, no ping
      // group) has no opinion, like a missing one.
      if (/operation not permitted|cap_net_raw/i.test(out))
        return finish({
          ok: false,
          statusCode: null,
          latencyMs: 0,
          error: "ping unavailable (not permitted)",
        });
      finish({
        ok: false,
        statusCode: null,
        latencyMs: elapsed,
        error: /unknown host|not known|could not resolve/i.test(out)
          ? "no records"
          : "no reply",
      });
    });
  });
}

/**
 * What a certificate check calls itself in SMTP's EHLO: this machine's
 * name when it has a domain in it, as the greeting asks for, and
 * otherwise one no server will mistake for a real host.
 */
const EHLO_NAME = os.hostname().includes(".")
  ? os.hostname()
  : "statoss-check.invalid";
/** An SMTP reply is read up to this much. */
const MAX_SMTP_REPLY_BYTES = 16 * 1024;

/**
 * SMTP up to the handshake: reads the 220 greeting, says EHLO, checks that
 * STARTTLS is offered, asks for it and reads its 220. Resolves with null
 * once the socket is ready for TLS, else with why not. Nothing is sent
 * after STARTTLS, so no bytes are left over for the handshake to trip on.
 * @param {import("node:net").Socket} socket
 * @param {number} deadline A performance.now() time.
 * @returns {Promise<string | null>}
 */
export function smtpStartTls(socket, deadline) {
  return new Promise((resolve) => {
    let buffer = "";
    let step = /** @type {"greeting" | "ehlo" | "starttls"} */ ("greeting");
    let done = false;
    /** @param {string | null} why */
    const end = (why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onEnd);
      socket.removeListener("error", onError);
      resolve(why);
    };
    /** The reply's lines, once its last line ("250 ...") has come. */
    const reply = () => {
      // CRLF as SMTP says, or a bare LF from a server that does not.
      const lines = buffer.split(/\r?\n/);
      // The last element is what has come of a line not yet ended.
      const whole = lines.slice(0, -1);
      const last = whole.findIndex((l) => /^\d{3}( |$)/.test(l));
      if (last < 0) return null;
      buffer = lines.slice(last + 1).join("\r\n");
      return whole.slice(0, last + 1);
    };
    /** @param {Buffer} chunk */
    const onData = (chunk) => {
      buffer += chunk.toString("latin1");
      if (buffer.length > MAX_SMTP_REPLY_BYTES)
        return end("SMTP reply too long");
      // Every whole line of a reply starts with its code.
      const odd = buffer
        .split(/\r?\n/)
        .slice(0, -1)
        .find((l) => !/^\d{3}([ -]|$)/.test(l));
      if (odd !== undefined) return end(`not SMTP: ${shown(odd, 80)}`);
      for (let lines = reply(); lines !== null; lines = reply()) {
        const code = lines[lines.length - 1].slice(0, 3);
        const first = shown(lines[0], 120);
        if (step === "greeting") {
          if (code !== "220") return end(`SMTP greeting: ${first}`);
          step = "ehlo";
          socket.write(`EHLO ${EHLO_NAME}\r\n`);
        } else if (step === "ehlo") {
          if (code !== "250") return end(`SMTP EHLO refused: ${first}`);
          if (!lines.some((l) => /^\d{3}[ -]STARTTLS\b/i.test(l)))
            return end("STARTTLS not offered");
          step = "starttls";
          socket.write("STARTTLS\r\n");
        } else {
          if (code !== "220") return end(`STARTTLS refused: ${first}`);
          if (buffer !== "") return end("SMTP sent more after STARTTLS");
          return end(null);
        }
      }
    };
    const onEnd = () => end("SMTP connection closed");
    /** @param {Error} err */
    const onError = (err) => end(errorCode(err));
    const timer = setTimeout(
      () => end("timeout"),
      Math.max(1, deadline - performance.now()),
    );
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    socket.once("error", onError);
  });
}

/**
 * A TLS handshake with the server, then a look at the certificate it sent:
 * it has to be valid for the hostname and not expire within `warnDays`.
 * With `starttls` "smtp" the connection speaks SMTP first and asks for
 * STARTTLS, as a mail server on port 25 or 587 wants.
 * @param {CheckSpec} spec
 * @returns {Promise<CheckOutcome>}
 */
async function certificateCheck(spec) {
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const port = spec.port ?? 443;
  const warnDays = spec.warnDays ?? DEFAULT_CERTIFICATE_WARN_DAYS;
  const start = performance.now();
  const guarded = await guard(spec.url, start);
  if (guarded.refused) return guarded.refused;
  const { dnsMs } = guarded;
  if (guarded.lookupError)
    return {
      ok: false,
      statusCode: null,
      latencyMs: since(start),
      error: errorCode(guarded.lookupError),
      timing: noTiming(dnsMs),
      address: null,
    };
  /** @type {import("./connect.mjs").Raced} */
  let won;
  try {
    won = await raceConnect(guarded.addresses, port, { timeoutMs });
  } catch (err) {
    return {
      ok: false,
      statusCode: null,
      latencyMs: since(start),
      error: connectFailure(err),
      timing: noTiming(dnsMs),
      address: null,
    };
  }
  const { connectMs, address } = won;
  if (spec.starttls === "smtp") {
    const why = await smtpStartTls(won.socket, start + timeoutMs);
    if (why !== null) {
      won.socket.destroy();
      return {
        ok: false,
        statusCode: null,
        latencyMs: since(start),
        error: why,
        timing: { ...noTiming(dnsMs), connectMs },
        address,
      };
    }
  }
  const tlsStart = performance.now();
  return new Promise((resolve) => {
    let done = false;
    /**
     * @param {Omit<CheckOutcome, "timing" | "address">} outcome
     * @param {boolean} shook Whether the handshake finished.
     */
    const finish = (outcome, shook) => {
      if (done) return;
      done = true;
      socket.destroy();
      won.socket.destroy();
      resolve({
        ...outcome,
        timing: {
          ...noTiming(dnsMs),
          connectMs,
          tlsMs: shook ? since(tlsStart) : null,
        },
        address,
      });
    };
    const bare = spec.url.replace(/^\[|\]$/g, "");
    // Verification is not switched off: the socket still checks the chain
    // and the hostname and reports the result in `authorized`. Rejecting
    // would end the handshake with a bare socket error; reading the verdict
    // instead lets the check say why the certificate is bad.
    const socket = tlsConnect({
      socket: won.socket,
      host: bare,
      // A name is sent; an address literal has none to send.
      ...(isIP(bare) ? {} : { servername: bare }),
      rejectUnauthorized: false,
    });
    const remaining = Math.max(1, timeoutMs - since(start));
    socket.setTimeout(remaining, () =>
      finish(
        {
          ok: false,
          statusCode: null,
          latencyMs: since(start),
          error: "timeout",
        },
        false,
      ),
    );
    socket.once("error", (err) =>
      finish(
        {
          ok: false,
          statusCode: null,
          latencyMs: since(start),
          error: errorCode(err),
        },
        false,
      ),
    );
    socket.once("secureConnect", () => {
      const latencyMs = since(start);
      /** @param {Omit<CheckOutcome, "timing" | "address">} outcome */
      const read = (outcome) => finish(outcome, true);
      if (!socket.authorized) {
        const reason = socket.authorizationError;
        return read({
          ok: false,
          statusCode: null,
          latencyMs,
          error: `certificate invalid (${
            reason instanceof Error ? errorCode(reason) : String(reason)
          })`,
        });
      }
      const cert = socket.getPeerCertificate();
      const validTo = Date.parse(cert.valid_to);
      if (Number.isNaN(validTo))
        return read({
          ok: false,
          statusCode: null,
          latencyMs,
          error: "certificate invalid (no expiry date)",
        });
      const daysLeft = Math.floor((validTo - Date.now()) / DAY_MS);
      if (daysLeft < 0)
        return read({
          ok: false,
          statusCode: null,
          latencyMs,
          error: "certificate expired",
          expiresAt: validTo,
        });
      if (daysLeft < warnDays)
        return read({
          ok: false,
          statusCode: null,
          latencyMs,
          error: `certificate expires in ${daysLeft} days`,
          expiresAt: validTo,
        });
      read({
        ok: true,
        statusCode: null,
        latencyMs,
        error: null,
        expiresAt: validTo,
      });
    });
  });
}

/**
 * Asks the registry through RDAP when the domain expires. Registries that
 * publish no expiry date pass, since the alternative is a false outage. So do
 * those without an RDAP server, such as .de and .eu: rdap.org then answers 404
 * itself, where it sends every other question on to the registry.
 * @param {CheckSpec} spec
 * @returns {Promise<CheckOutcome>}
 */
async function domainCheck(spec) {
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const warnDays = spec.warnDays ?? DEFAULT_DOMAIN_WARN_DAYS;
  const start = performance.now();
  try {
    const res = await fetch(
      `https://rdap.org/domain/${encodeURIComponent(spec.url)}`,
      {
        headers: {
          accept: "application/rdap+json, application/json",
          "user-agent": USER_AGENT,
        },
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
      },
    );
    const latencyMs = since(start);
    if (res.status === 404) {
      void res.body?.cancel().catch(() => {});
      if (URL.parse(res.url)?.hostname === "rdap.org")
        return { ok: true, statusCode: 404, latencyMs, error: null };
      return {
        ok: false,
        statusCode: 404,
        latencyMs,
        error: "domain not registered",
      };
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return {
        ok: false,
        statusCode: res.status,
        latencyMs,
        error: `registry answered ${res.status}`,
      };
    }
    const body = await res.json();
    const events = Array.isArray(body?.events) ? body.events : [];
    const expiry = events.find(
      (e) =>
        typeof e?.eventAction === "string" && e.eventAction === "expiration",
    );
    const expiresAt = expiry ? Date.parse(expiry.eventDate) : NaN;
    if (Number.isNaN(expiresAt))
      return { ok: true, statusCode: res.status, latencyMs, error: null };
    const daysLeft = Math.floor((expiresAt - Date.now()) / DAY_MS);
    if (daysLeft < 0)
      return {
        ok: false,
        statusCode: res.status,
        latencyMs,
        error: "domain expired",
        expiresAt,
      };
    if (daysLeft < warnDays)
      return {
        ok: false,
        statusCode: res.status,
        latencyMs,
        error: `domain expires in ${daysLeft} days`,
        expiresAt,
      };
    return {
      ok: true,
      statusCode: res.status,
      latencyMs,
      error: null,
      expiresAt,
    };
  } catch (err) {
    const latencyMs = since(start);
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      statusCode: null,
      latencyMs,
      error: isTimeout ? "timeout" : describeFailure(err),
    };
  }
}
