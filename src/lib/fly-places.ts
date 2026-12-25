import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Db } from "@/db";
import { env } from "./env";
import { isPrivateAddress } from "./net";
import {
  addStartedProber,
  removeProber,
  storedProber,
  storedProbers,
} from "./prober-registry";
import { forgetProber } from "./prober";
import { FLY_PLACES, type Place } from "./regions";

/*
 * Probers on Fly.io, started and stopped from the Probers screen through
 * the Machines API. Nothing here runs on its own: a machine costs money,
 * so one starts only when the admin clicks Start, and stops only when they
 * click Stop. A machine is only ever stopped when it carries this server's
 * own metadata, so a token that can see other apps never touches theirs.
 */

const API = "https://api.machines.dev/v1";

/** What the calls need, so tests can hand in a fetch of their own. */
export interface FlyDeps {
  fetch: typeof fetch;
  token: string;
  app: string;
  org: string;
  image: string;
  /** Where the prober polls: this server's address. */
  appUrl: string;
  secret: string;
}

/** The deps from the environment, or null without FLY_API_TOKEN. */
export function flyDeps(): FlyDeps | null {
  const token = env.flyApiToken;
  if (!token) return null;
  return {
    fetch,
    token,
    app: env.flyProberApp,
    org: env.flyOrg,
    image: env.proberImage,
    appUrl: env.appUrl,
    secret: env.proberSecret,
  };
}

/** Whether an address can be reached from the internet, as far as it says. */
function reachable(appUrl: string): boolean {
  const { hostname } = new URL(appUrl);
  const bare = hostname.replace(/^\[|\]$/g, "");
  if (isIP(bare)) return !isPrivateAddress(bare);
  return bare.includes(".") && !/\.(local|localhost|internal|lan)$/.test(bare);
}

/** Marks a machine as one of this server's probers. */
export const FLY_MARK = "statoss_prober";
/** Which server it belongs to: a hash of the prober secret, not the secret. */
export const FLY_SERVER = "statoss_server";

export function serverMark(secret: string): string {
  return createHash("sha256")
    .update(`statoss-server:${secret}`)
    .digest("hex")
    .slice(0, 16);
}

/** The regions a prober can be started in, by Fly.io's code. */
export function flyRegions(): readonly Place[] {
  return FLY_PLACES;
}

interface Machine {
  id: string;
  name?: string;
  region: string;
  state: string;
  config?: { metadata?: Record<string, string> };
}

export class FlyError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function call<T>(
  deps: FlyDeps,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await deps.fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${deps.token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) {
    let said = text.slice(0, 200);
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === "string") said = parsed.error;
    } catch {
      // Not JSON: the text itself.
    }
    throw new FlyError(
      `Fly.io said ${res.status}${said ? `: ${said}` : ""}`,
      res.status,
    );
  }
  return (text ? JSON.parse(text) : null) as T;
}

/** Makes the probers' app when it is not there yet. */
async function ensureApp(deps: FlyDeps): Promise<void> {
  try {
    await call(deps, "GET", `/apps/${encodeURIComponent(deps.app)}`);
    return;
  } catch (err) {
    if (!(err instanceof FlyError) || err.status !== 404) throw err;
  }
  await call(deps, "POST", "/apps", {
    app_name: deps.app,
    org_slug: deps.org,
  });
}

/**
 * A free name for a prober in a region: its code, which Fly.io's place
 * names go by, then "ams-2" and on.
 */
export function freeName(code: string, taken: ReadonlySet<string>): string {
  if (!taken.has(code)) return code;
  for (let n = 2; ; n++) if (!taken.has(`${code}-${n}`)) return `${code}-${n}`;
}

export type FlyResult<T> =
  { ok: true; value: T } | { ok: false; error: string };

function failed(err: unknown): { ok: false; error: string } {
  return {
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Starts a prober in a Fly.io region: makes the app when needed, then the
 * smallest shared machine running the prober image, told this server's
 * address and secret, and stores it so the screen shows it starting.
 */
export async function startFlyProber(
  db: Db,
  code: string,
  deps: FlyDeps,
  now = Date.now(),
): Promise<FlyResult<{ name: string; machineId: string }>> {
  const place = FLY_PLACES.find((p) => p.code === code);
  if (!place) return { ok: false, error: "Pick a region from the list." };
  if (!reachable(deps.appUrl))
    return {
      ok: false,
      error: `A prober on Fly.io cannot reach ${deps.appUrl}, which is not an address on the internet. Set APP_URL to one that is.`,
    };
  const name = freeName(code, new Set(storedProbers(db).map((p) => p.name)));
  try {
    await ensureApp(deps);
    const made = await call<Machine>(
      deps,
      "POST",
      `/apps/${encodeURIComponent(deps.app)}/machines`,
      {
        name: `prober-${name}`,
        region: code,
        config: {
          image: deps.image,
          env: {
            STATOSS_URL: deps.appUrl,
            PROBER_SECRET: deps.secret,
            PROBER_NAME: name,
          },
          guest: { cpu_kind: "shared", cpus: 1, memory_mb: 256 },
          restart: { policy: "always" },
          metadata: {
            [FLY_MARK]: name,
            [FLY_SERVER]: serverMark(deps.secret),
          },
        },
      },
    );
    addStartedProber(
      db,
      {
        name,
        region: place.region,
        // "ams" is called after its region already; "ams-2" is not.
        label: name === code ? null : place.label,
        source: "fly",
        flyMachineId: made.id,
      },
      now,
    );
    return { ok: true, value: { name, machineId: made.id } };
  } catch (err) {
    return failed(err);
  }
}

/** Whether a machine is the one this server started under that name. */
export function ours(machine: Machine, name: string, secret: string): boolean {
  const meta = machine.config?.metadata ?? {};
  return meta[FLY_MARK] === name && meta[FLY_SERVER] === serverMark(secret);
}

/**
 * Stops a prober this server started on Fly.io: destroys its machine,
 * after checking that it carries this server's metadata, and forgets it.
 * A machine that is gone already is no error.
 */
export async function stopFlyProber(
  db: Db,
  name: string,
  deps: FlyDeps,
): Promise<FlyResult<null>> {
  const row = storedProber(db, name);
  if (!row || row.source !== "fly" || !row.flyMachineId)
    return { ok: false, error: "This prober was not started from here." };
  const path = `/apps/${encodeURIComponent(deps.app)}/machines/${encodeURIComponent(row.flyMachineId)}`;
  try {
    let machine: Machine | null = null;
    try {
      machine = await call<Machine>(deps, "GET", path);
    } catch (err) {
      if (!(err instanceof FlyError) || err.status !== 404) throw err;
    }
    if (machine && machine.state !== "destroyed") {
      if (!ours(machine, name, deps.secret))
        return {
          ok: false,
          error:
            "That machine does not carry this server's mark, so it was left alone. Remove it on Fly.io if it is not wanted.",
        };
      await call(deps, "DELETE", `${path}?force=true`);
    }
    removeProber(db, name);
    forgetProber(name);
    return { ok: true, value: null };
  } catch (err) {
    return failed(err);
  }
}
