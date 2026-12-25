"use server";

import { revalidatePath } from "next/cache";
import { getDrizzle } from "@/db";
import { isAdmin } from "@/lib/admin";
import { audit } from "@/lib/audit";
import { flyDeps, startFlyProber, stopFlyProber } from "@/lib/fly-places";
import { forgetProber } from "@/lib/prober";
import {
  removeProber,
  renameProber,
  setProberRegion,
  storedProber,
} from "@/lib/prober-registry";
import { regionName } from "@/lib/regions";
import { requireTeam } from "@/lib/session";
import type { ActionState } from "../actions";

/*
 * The Probers screen's actions, for the server's admin alone: rename a
 * prober, move it to a region, forget it, and start or stop one on Fly.io.
 * Starting and stopping cost or save money, so they happen here, on a
 * click, and nowhere else.
 */

async function admin() {
  const { session, team } = await requireTeam();
  if (!isAdmin(session.user)) return null;
  return { session, teamId: team.id };
}

const NOT_ADMIN = { error: "Only the server's admin can change the probers." };

function proberName(formData: FormData): string {
  return String(formData.get("name") ?? "").trim();
}

function done(message: string): ActionState {
  revalidatePath("/app/probers");
  return { ok: true, message };
}

export async function renameProberAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const who = await admin();
  if (!who) return NOT_ADMIN;
  const name = proberName(formData);
  const db = getDrizzle();
  if (!storedProber(db, name)) return { error: "There is no such prober." };
  const label = String(formData.get("label") ?? "").trim();
  if (label.length > 80) return { error: "Keep the name to 80 characters." };
  renameProber(db, name, label === "" ? null : label);
  await audit(
    who.teamId,
    who.session.user,
    "server.changed",
    { type: "prober", id: name, label: name },
    label === "" ? "name cleared" : `named ${label}`,
  );
  return done(label === "" ? "Shown by its own name again." : "Renamed.");
}

export async function setProberRegionAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const who = await admin();
  if (!who) return NOT_ADMIN;
  const name = proberName(formData);
  const region = String(formData.get("region") ?? "").trim();
  if (region === "") return { error: "Type a region, such as Europe." };
  if (region.length > 60) return { error: "Keep the region to 60 characters." };
  const key = setProberRegion(getDrizzle(), name, region);
  if (key === null)
    return {
      error: storedProber(getDrizzle(), name)
        ? "A region needs a letter or a digit in its name."
        : "There is no such prober.",
    };
  await audit(
    who.teamId,
    who.session.user,
    "server.changed",
    { type: "prober", id: name, label: name },
    `moved to ${regionName(key)}`,
  );
  return done(`In ${regionName(key)} now.`);
}

export async function removeProberAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const who = await admin();
  if (!who) return NOT_ADMIN;
  const name = proberName(formData);
  const db = getDrizzle();
  const row = storedProber(db, name);
  if (!row) return { error: "There is no such prober." };
  if (row.source === "fly" && row.flyMachineId)
    return { error: "Stop it first: its machine is still on Fly.io." };
  removeProber(db, name);
  forgetProber(name);
  await audit(
    who.teamId,
    who.session.user,
    "server.changed",
    { type: "prober", id: name, label: name },
    "removed",
  );
  return done("Removed.");
}

export async function startFlyProberAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const who = await admin();
  if (!who) return NOT_ADMIN;
  const deps = flyDeps();
  if (!deps) return { error: "Set FLY_API_TOKEN to start probers on Fly.io." };
  const code = String(formData.get("region") ?? "").trim();
  const started = await startFlyProber(getDrizzle(), code, deps);
  if (!started.ok) return { error: started.error };
  await audit(
    who.teamId,
    who.session.user,
    "server.changed",
    { type: "prober", id: started.value.name, label: started.value.name },
    `started on Fly.io in ${code}`,
  );
  return done(
    `Started ${started.value.name}. It shows as online once it has polled, usually within a minute.`,
  );
}

export async function stopFlyProberAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const who = await admin();
  if (!who) return NOT_ADMIN;
  const deps = flyDeps();
  if (!deps) return { error: "Set FLY_API_TOKEN to stop probers on Fly.io." };
  const name = proberName(formData);
  const stopped = await stopFlyProber(getDrizzle(), name, deps);
  if (!stopped.ok) return { error: stopped.error };
  await audit(
    who.teamId,
    who.session.user,
    "server.changed",
    { type: "prober", id: name, label: name },
    "stopped on Fly.io",
  );
  return done(`Stopped ${name}. Its machine is gone.`);
}
