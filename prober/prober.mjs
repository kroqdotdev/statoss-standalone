#!/usr/bin/env node
// A StatOSS prober: another place to check from. Runs on any box with
// Node 22 and outbound HTTPS: asks the server for checks to run, runs them,
// and posts what it saw. Nothing listens, so it works behind NAT.
//
//   STATOSS_URL=https://status.example.com PROBER_SECRET=... node prober.mjs
//
// PROBER_NAME is what the server files this place's checks under; on
// Fly.io it defaults to the machine's region code (FLY_REGION), and the
// server knows that code's region and place. Elsewhere PROBER_REGION says
// which region it is in ("Europe", or any name, such as "Office") and
// PROBER_LABEL what visitors see it called ("Frankfurt, Germany"); the
// Probers screen can change both. PROBER_CONCURRENCY caps how many checks
// run at once (16 unless set). Ping checks need the system's ping command;
// everything else is Node alone. Two probers may run under one name: each
// takes only the checks it has room for. Private addresses follow
// ALLOW_PRIVATE_TARGETS (1 allows them, 0 refuses them); unset, the
// prober does what its server does, and refuses them until the server
// has said.

import { undiciAgent } from "./agent.mjs";
import { runCheck } from "./check.mjs";
import { hostStats, primeHostStats } from "./host.mjs";
import { limiter } from "./limit.mjs";
import { followServer } from "./net.mjs";

const base = (process.env.STATOSS_URL ?? "").replace(/\/$/, "");
const secret = process.env.PROBER_SECRET ?? "";
const fly = process.env.FLY_REGION ?? "";
const name = process.env.PROBER_NAME || fly;
const region = process.env.PROBER_REGION ?? "";
const label = process.env.PROBER_LABEL ?? "";
const concurrency = Number(process.env.PROBER_CONCURRENCY ?? "16") || 16;
if (!base || !secret) {
  console.error("Set STATOSS_URL and PROBER_SECRET.");
  process.exit(1);
}
/** Notes whether the server lets checks reach private addresses. */
const heardPrivateTargets = followServer();
// Every check goes through this, so the cap holds even when an app that
// does not know about slots hands out more than there is room for.
const limit = limiter(concurrency);
/**
 * Checks this prober holds at most: those running and as many again
 * waiting for a slot, so a check that ends is followed at once by the
 * next without a round trip to the app. A waiting check whose time runs
 * out is dropped (see run).
 */
const capacity = concurrency * 2;
/** Room enough to be worth a poll while busy: half a slot's worth of checks. */
const refill = Math.max(1, Math.floor(concurrency / 2));

/** How long an idle poll waits for work, under Cloudflare's 100 seconds. */
const IDLE_WAIT_S = 55;
/** How long results wait for others to share their post. */
const FLUSH_MS = 250;
/** The machine's figures go along at most this often. */
const HOST_EVERY_MS = 60_000;

/**
 * Connections to the app stay open for a minute between requests. Results
 * can go out half a minute apart on a quiet box, and fetch's own
 * connections close after 4 seconds idle, so each post paid a new TLS
 * handshake and often a new lookup of the app's hostname. A server that
 * asks for less (Node's own asks for 5 seconds) is obeyed.
 */
const app = undiciAgent({ keepAliveTimeout: 60_000 });

const headers = {
  authorization: `Bearer ${secret}`,
  "content-type": "application/json",
};

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {URL} url
 * @param {RequestInit} init
 */
const call = (url, init) =>
  fetch(url, app ? { ...init, dispatcher: app } : init);

/** Checks handed to this prober and not finished yet, running or waiting. */
let running = 0;
let hostSentAt = 0;
/** Wakes the poll loop when a check ends, while it waits for room. */
let roomFreed = /** @type {(() => void) | null} */ (null);

/**
 * While full: until there is room for `refill` checks, or `ms` pass, so
 * this prober still polls often enough to count as alive and a busy one
 * asks for work a few times a second, not once per check.
 * @param {number} ms
 */
function waitForRoom(ms) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      roomFreed = null;
      resolve(undefined);
    };
    const timer = setTimeout(done, ms);
    roomFreed = () => {
      if (capacity - running >= refill) done();
    };
  });
}

/** What the last minute held, logged as one line. */
const minute = {
  checks: 0,
  failed: 0,
  expired: 0,
  polls: 0,
  posts: 0,
  retries: 0,
  slowestMs: 0,
};

/**
 * Asks for as many checks as there is room for, waiting up to IDLE_WAIT_S
 * for work to arrive. With none free the poll only says this prober is
 * alive, and the app answers at once.
 */
async function poll() {
  const slots = Math.max(0, capacity - running);
  const url = new URL(`${base}/api/prober/jobs`);
  url.searchParams.set("wait", String(slots > 0 ? IDLE_WAIT_S : 0));
  url.searchParams.set("slots", String(slots));
  if (name) url.searchParams.set("name", name);
  // Where this prober is, so the server needs no setup for it.
  if (region) url.searchParams.set("region", region);
  if (label) url.searchParams.set("label", label);
  if (fly) url.searchParams.set("fly", fly);
  /** @type {Record<string, string>} */
  const extra = {};
  // The machine's figures, so the app can show this location's load,
  // memory and disk next to its own; once a minute is plenty.
  if (Date.now() - hostSentAt >= HOST_EVERY_MS) {
    extra["x-statoss-host"] = JSON.stringify(await hostStats(process.cwd()));
    hostSentAt = Date.now();
  }
  minute.polls++;
  const res = await call(url, {
    headers: { ...headers, ...extra },
    signal: AbortSignal.timeout((IDLE_WAIT_S + 20) * 1000),
  });
  if (!res.ok) throw new Error(`jobs: ${res.status}`);
  const { jobs, privateTargets } = await res.json();
  // An older server says nothing, and private addresses stay refused.
  heardPrivateTargets(privateTargets);
  return Array.isArray(jobs) ? jobs : [];
}

/**
 * Posts outcomes, once more a second later if the first try fails: the
 * app drops ids it has already answered or given up on, so a post that
 * did arrive the first time does no harm the second.
 * @param {unknown[]} results
 */
async function post(results) {
  const url = new URL(`${base}/api/prober/results`);
  if (name) url.searchParams.set("name", name);
  const send = () =>
    call(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ results }),
      signal: AbortSignal.timeout(15_000),
    });
  minute.posts++;
  let res;
  try {
    res = await send();
    if (res.ok) return;
  } catch {
    // Tried again below.
  }
  await sleep(1000);
  minute.retries++;
  res = await send();
  if (!res.ok) throw new Error(`results: ${res.status}`);
}

/** @type {Array<{ id: string, outcome: object }>} */
let outbox = [];
/** @type {ReturnType<typeof setTimeout> | null} */
let flushTimer = null;

/**
 * The host of a URL, or nothing when there is no URL to read.
 * @param {string | undefined} url
 */
function hostOf(url) {
  try {
    return url ? new URL(url).host : "";
  } catch {
    return "";
  }
}

/**
 * Each result goes out as soon as its check ends, together with any that
 * end within FLUSH_MS: a slow check no longer holds back the ones that ran
 * beside it, and a busy prober still sends a few posts a second, not one
 * per check.
 * @param {{ id: string, outcome: object }} result
 */
function deliver(result) {
  outbox.push(result);
  flushTimer ??= setTimeout(() => {
    flushTimer = null;
    const batch = outbox;
    outbox = [];
    post(batch).catch((err) =>
      console.error(`[prober] ${err instanceof Error ? err.message : err}`),
    );
  }, FLUSH_MS);
}

/**
 * Runs one job. One whose time ran out, or nearly, before a slot came free
 * is dropped: the server gives up on it and runs the check elsewhere.
 * @param {{ id: string, spec: import("./check.mjs").CheckSpec, expiresInMs?: number }} job
 */
async function run(job) {
  const expiresAt =
    typeof job.expiresInMs === "number" ? Date.now() + job.expiresInMs : null;
  running++;
  try {
    /** @type {import("./check.mjs").CheckOutcome | null} */
    const outcome = await limit(async () => {
      // Under a second left: the answer would arrive after the app gave up.
      if (expiresAt !== null && expiresAt - Date.now() < 1000) return null;
      try {
        return await runCheck(job.spec);
      } catch (err) {
        return {
          ok: false,
          statusCode: null,
          latencyMs: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
    if (outcome === null) {
      minute.expired++;
      return;
    }
    minute.checks++;
    minute.slowestMs = Math.max(minute.slowestMs, outcome.latencyMs);
    if (!outcome.ok) {
      minute.failed++;
      // The host alone: the path and query can carry a customer's data.
      console.log(
        `fail ${outcome.latencyMs} ms ${hostOf(job.spec.url)} ${outcome.error ?? ""}`,
      );
    }
    deliver({ id: job.id, outcome });
  } finally {
    running--;
    roomFreed?.();
  }
}

setInterval(() => {
  if (minute.checks === 0 && minute.retries === 0 && minute.expired === 0)
    return;
  console.log(
    `[prober] last minute: ${minute.checks} checks, ${minute.failed} failed${minute.expired > 0 ? `, ${minute.expired} too late to start` : ""}, ${minute.polls} polls, ${minute.posts} posts${minute.retries > 0 ? `, ${minute.retries} posted again` : ""}, slowest ${minute.slowestMs} ms`,
  );
  for (const key of Object.keys(minute)) minute[key] = 0;
}, 60_000).unref();

console.log(
  `[prober] polling ${base}${name ? ` as ${name}` : ""}${region ? ` in ${region}` : ""}, ${concurrency} checks at once`,
);
primeHostStats();
/**
 * The longest wait after a failed poll. An app that restarts is back
 * within seconds, and while this prober waits every turn it would have
 * taken runs on the app's own box instead.
 */
const MAX_BACKOFF_MS = 5000;
let backoff = 1000;
for (;;) {
  try {
    // A poll at least every second keeps this prober counted as alive and
    // a check held for it picked up well inside the app's 3 seconds; one
    // as soon as there is room asks for work to fill it.
    if (capacity - running < refill) await waitForRoom(1000);
    const jobs = await poll();
    // Not awaited: the next poll goes out at once, for the room left.
    for (const job of jobs)
      run(job).catch((err) =>
        console.error(`[prober] ${err instanceof Error ? err.message : err}`),
      );
    backoff = 1000;
  } catch (err) {
    console.error(`[prober] ${err instanceof Error ? err.message : err}`);
    await sleep(backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
}
