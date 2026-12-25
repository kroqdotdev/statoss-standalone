import { z } from "zod";
import { getDrizzle } from "@/db";
import type { HostStats } from "@/lib/host";
import { privateTargetsAllowed } from "@/lib/net";
import { authorizeProber, takeJobs, UNNAMED_PROBER } from "@/lib/prober";
import { ensureProbers, noteProber } from "@/lib/prober-registry";

export const dynamic = "force-dynamic";

const hostSchema = z.object({
  hostname: z.string(),
  platform: z.string(),
  arch: z.string(),
  nodeVersion: z.string(),
  cpus: z.number(),
  cpuModel: z.string(),
  cpuBusy: z.number().nullable(),
  load: z.array(z.number()),
  memTotal: z.number(),
  memAvailable: z.number(),
  swapTotal: z.number(),
  swapUsed: z.number(),
  uptimeSeconds: z.number(),
  disk: z.object({ total: z.number(), free: z.number() }).nullable(),
  container: z
    .object({
      memory: z.number(),
      memoryMax: z.number().nullable(),
      cpuBusy: z.number().nullable(),
    })
    .nullable(),
  process: z.object({
    rss: z.number(),
    heapUsed: z.number(),
    uptimeSeconds: z.number(),
  }),
});

/** The prober sends its machine's figures as a JSON header. A bad one is ignored. */
function parseHost(request: Request): HostStats | null {
  const raw = request.headers.get("x-statoss-host");
  if (!raw) return null;
  try {
    const parsed = hostSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Long-polled by the probers: jobs to run, or none after `wait` seconds (at
 * most 60, well inside Cloudflare's 100). `slots` is how many checks the
 * prober can start now; a prober that does not say takes any number.
 * `region`, `label` and `fly` (its Fly.io region code) say where it is;
 * an older prober that sends none of them is put in this server's region.
 * `privateTargets` says whether this server lets checks reach private
 * addresses; a prober without ALLOW_PRIVATE_TARGETS of its own follows it.
 */
export async function GET(request: Request) {
  if (!authorizeProber(request))
    return Response.json({ error: "unauthorized" }, { status: 401 });
  const url = new URL(request.url);
  const wait = Math.min(
    60,
    Math.max(0, Number(url.searchParams.get("wait") ?? "20") || 0),
  );
  const name = url.searchParams.get("name");
  const db = getDrizzle();
  ensureProbers(db);
  try {
    noteProber(
      db,
      name?.trim() || UNNAMED_PROBER,
      {
        region: url.searchParams.get("region"),
        label: url.searchParams.get("label"),
        fly: url.searchParams.get("fly"),
      },
      Date.now(),
    );
  } catch (err) {
    // A read-only copy cannot store it; the poll is still served.
    console.error("[prober] could not note the prober", err);
  }
  const rawSlots = url.searchParams.get("slots");
  const slots =
    rawSlots === null
      ? undefined
      : Math.max(0, Math.floor(Number(rawSlots)) || 0);
  const jobs = await takeJobs(
    wait * 1000,
    name,
    Date.now(),
    parseHost(request),
    request.signal,
    slots,
  );
  return Response.json({ jobs, privateTargets: privateTargetsAllowed() });
}
