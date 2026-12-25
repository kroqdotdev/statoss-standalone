import { hostStats as read, primeHostStats } from "../../prober/host.mjs";
import type { HostStats } from "../../prober/host.mjs";
import { dirname } from "node:path";
import { env } from "./env";

export type { HostStats };

/** The machine this app runs on, with free space measured where the database lives. */
export function thisHost(): Promise<HostStats> {
  return read(dirname(env.dbPath));
}

export { primeHostStats };
