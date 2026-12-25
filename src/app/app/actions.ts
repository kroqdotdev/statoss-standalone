"use server";

import { serverLimits } from "@/lib/server-limits";
import { recordComponentState } from "@/lib/component-history";
import { and, asc, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getDrizzle, getSqlite } from "@/db";
import { bumpDataVersion } from "@/lib/data-version";
import { isTimezone } from "@/lib/format";
import { assetProblem, deleteAsset, setAsset } from "@/lib/page-assets";
import { monitor, statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { onCallSettingsPath } from "@/lib/on-call-place";
import { sendAlertAddressLink } from "@/lib/alert-address";
import {
  pageTestMessage,
  saveAlertSettings,
  sendPageTestAlert,
} from "@/lib/alert-settings";
import { alertsSlackUrl } from "@/lib/slack-subscribe";
import { parseNewDestination } from "@/lib/destination-form";
import { isRefused } from "@/lib/op-result";
import {
  monitorSpec,
  REMOTE_TYPES,
  runCheck,
  type CheckOutcome,
} from "@/lib/checker";
import { fromFormData, parseMonitorForm } from "@/lib/monitor-form";
import { clampRange } from "@/lib/ranges";
import { rateLimited } from "@/lib/api";
import {
  checkNowMessage,
  manualRunLimited,
  runMonitorNow,
} from "@/lib/manual-check";
import {
  removeCustomDomain,
  removedDomainDetail,
  saveCustomDomain,
} from "@/lib/page-domain";
import { readCustomCss, readFooterLinks } from "@/lib/page-customization";
import {
  ACCENT_MESSAGE,
  ACCENT_PATTERN,
  createStatusPage,
  pageSchema,
  pageSlugAfter,
  removePage,
  THEMES,
} from "@/lib/page-ops";
import { liveMonitor } from "@/lib/monitor-live";
import { getState, setState } from "@/lib/checks";
import {
  archiveMonitorRow,
  createMonitor,
  deleteMonitorRow,
  restoreMonitorRow,
  stepMonitor,
  updateMonitorRow,
} from "@/lib/monitor-ops";
import {
  homePlaceChoice,
  latencyChoice,
  uptimeRegionsChoice,
} from "@/lib/locations";
import { canManage } from "@/lib/teams";
import { publicPageUrl } from "@/lib/pages";
import { createProject } from "@/lib/projects";
import { projectPath } from "@/lib/scope";
import { audit } from "@/lib/audit";
import { requireTeam } from "@/lib/session";
import {
  fetchVendor,
  lookupVendorCached,
  normalizeVendorUrl,
  refreshVendorNow,
  storedVendor,
  vendorView,
  type VendorLookup,
} from "@/lib/vendors";

export interface ActionState {
  error?: string;
  ok?: boolean;
  /** Replaces the default "saved" line when set. */
  message?: string;
}

function firstIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? "Check the form and try again.";
}

/**
 * A page of the team. A project's on-call page is found only where onCall
 * is asked for: its alert settings are on-call's, the rest of a status
 * page (name, address, monitors, domain, removal) it does not have.
 */
async function ownedPage(pageId: string, onCall = false) {
  const { session, team } = await requireTeam();
  const page = getDrizzle()
    .select()
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, pageId),
        eq(statusPage.userId, team.id),
        onCall ? undefined : visiblePage,
      ),
    )
    .get();
  if (!page) redirect("/app");
  return { session, team, page };
}

/**
 * A new page, and its first monitor when an address to check is given:
 * the address is read first, so a mistake in it makes nothing. The name
 * and address fields come filled from the site's address, so pasting one
 * URL is enough to start. With a project named, the page joins it; with
 * none, it starts a project of its name.
 */
export async function createPage(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  const result = createStatusPage(
    getDrizzle(),
    team.id,
    serverLimits(),
    {
      name: String(formData.get("name") ?? ""),
      slug: String(formData.get("slug") ?? ""),
      url: String(formData.get("url") ?? ""),
      // Looked up within the team: another team's project is refused.
      projectId: String(formData.get("projectId") ?? "") || undefined,
    },
    Date.now(),
  );
  if ("error" in result) return { error: result.error };
  const { page, monitor: made } = result;
  await audit(team.id, session.user, "page.created", {
    type: "page",
    id: page.id,
    label: page.name,
  });
  if (made)
    await audit(
      team.id,
      session.user,
      "monitor.created",
      { type: "monitor", id: made.id, label: made.name },
      page.name,
    );
  revalidatePath("/app", "layout");
  redirect(`/app/${page.id}/monitors?setup=1`);
}

/**
 * A project with nothing in it yet, by name: what New project makes where
 * the team has no room for another status page. Made in the session's team.
 */
export async function createEmptyProject(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { session, team } = await requireTeam();
  // Anyone on the team who may make a status page may make a project.
  const made = createProject(
    getDrizzle(),
    team.id,
    { name: String(formData.get("name") ?? "") },
    Date.now(),
  );
  if ("error" in made) return { error: made.error };
  await audit(team.id, session.user, "project.created", {
    type: "project",
    id: made.project.id,
    label: made.project.name,
  });
  revalidatePath("/app", "layout");
  redirect(projectPath(made.project.id));
}

export async function updatePage(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  const parsed = pageSchema.safeParse({
    name: formData.get("name"),
    slug: formData.get("slug") ?? "",
    description: formData.get("description") ?? "",
    supportUrl: formData.get("supportUrl") ?? "",
    uptimeTarget: formData.get("uptimeTarget") ?? "",
  });
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  const { name, uptimeTarget, description, supportUrl } = parsed.data;
  const chosen = pageSlugAfter(getDrizzle(), page, parsed.data.slug);
  if ("error" in chosen) return { error: chosen.error };
  const { slug } = chosen;
  // Drawn only where there are locations to choose; without it the choice stays.
  const latency =
    formData.get("hasLatency") === "1"
      ? latencyChoice(formData.getAll("latencyLocations").map(String))
      : null;
  if (latency && "error" in latency) return { error: latency.error };
  const uptime =
    formData.get("hasUptimeRegions") === "1"
      ? uptimeRegionsChoice(formData.getAll("uptimeRegions").map(String))
      : null;
  if (uptime && "error" in uptime) return { error: uptime.error };
  const home =
    formData.get("hasHomePlaces") === "1"
      ? homePlaceChoice(
          formData.getAll("homePlaces").map(String).filter(Boolean),
        )
      : null;
  if (home && "error" in home) return { error: home.error };
  getDrizzle()
    .update(statusPage)
    .set({
      name,
      slug,
      uptimeTarget,
      description,
      supportUrl,
      ...(latency ? { latencyLocations: latency.value } : {}),
      ...(uptime ? { uptimeRegions: uptime.value } : {}),
      ...(home ? { homePlaces: home.value } : {}),
    })
    .where(eq(statusPage.id, page.id))
    .run();
  bumpDataVersion();
  await audit(
    team.id,
    session.user,
    "page.changed",
    { type: "page", id: page.id, label: name },
    [
      "settings",
      ...(name === page.name ? [] : [`was ${page.name}`]),
      // The old address is free for anyone once this is saved.
      ...(slug === page.slug ? [] : [`address ${page.slug} to ${slug}`]),
    ].join(", "),
  );
  revalidatePath(`/app/${page.id}`, "layout");
  revalidatePath("/app");
  if (slug !== page.slug)
    return {
      ok: true,
      message: `Page saved. It is now at ${publicPageUrl(slug).replace(/^https?:\/\//, "")}; the old address stops working.`,
    };
  return { ok: true };
}

/**
 * The Alerts tab's one form: when alerts go out, which of the account's
 * destinations get them, and a new destination typed in, all saved by the
 * one button so nothing typed on the tab is left unsaved. Everything is
 * checked before anything is saved. A new destination joins the account's
 * list, ticked on this page; an email address other than the account's
 * waits for the link sent to it. The checks are in src/lib/alert-settings.ts,
 * which the API uses as well.
 */
export async function updateAlertSettings(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId, true);
  const now = Date.now();
  // On-call, for a manager: who is paged, and how long an acknowledgement
  // holds. The fields are only drawn for one, so a form without them
  // changes nothing.
  const policy =
    formData.get("hasPolicy") === "1"
      ? String(formData.get("policyId") ?? "") || null
      : undefined;
  const ack =
    formData.get("hasAck") === "1"
      ? Number(formData.get("ackTimeoutMinutes"))
      : undefined;
  // How long an automatic incident waits before subscribers are told;
  // -1 for never. The owner's own posts reach them either way.
  const outage =
    formData.get("hasSubscriberOutage") === "1"
      ? formData.get("when") === "never"
        ? ("never" as const)
        : String(formData.get("subscriberOutageMinutes") ?? "")
      : undefined;
  const regionHold =
    formData.get("hasRegionHold") === "1"
      ? String(formData.get("regionHoldMinutes") ?? "")
      : undefined;
  const slack = formData.get("then") === "slack";
  const saved = saveAlertSettings(
    getDrizzle(),
    team,
    page,
    {
      alertsEnabled: formData.get("alertsEnabled") === "on",
      alertOwnerEmail: formData.get("alertOwnerEmail") === "on",
      repeatAlertMinutes: String(formData.get("repeatAlertMinutes") ?? ""),
      monthlyReport: formData.get("monthlyReport") === "on",
      added: parseNewDestination((k) => formData.get(k)),
      destinationIds: formData.getAll("destination").map(String),
      memberIds: formData.getAll("member").map(String),
      slack,
      policyId: policy,
      ackTimeoutMinutes: ack,
      subscriberOutage: outage,
      regionHold,
    },
    now,
  );
  if (isRefused(saved)) return { error: saved.error };
  for (const event of saved.events)
    await audit(
      team.id,
      session.user,
      event.action,
      event.target,
      event.detail,
    );
  revalidatePath(`/app/${page.id}`, "layout");
  revalidatePath("/app/account/alerts");
  // A project's on-call page is set up under On-call.
  if (page.internal && page.projectId)
    revalidatePath(onCallSettingsPath(page.projectId));
  // "Connect Slack" saves what is on the tab first, then goes to Slack.
  const toSlack = () =>
    slack ? redirect(alertsSlackUrl(team.id, page.id, now)) : undefined;
  const { fresh } = saved;
  if (!fresh) {
    toSlack();
    return { ok: true };
  }
  const sent = await sendAlertAddressLink(
    { pages: [page.name], ownerEmail: team.ownerEmail },
    fresh.address,
    fresh.token,
    team.id,
  ).catch((err: unknown) => {
    console.error("[alerts] confirmation link failed", err);
    return false;
  });
  toSlack();
  return {
    ok: true,
    message: sent
      ? `Saved. Alerts go to ${fresh.address} once the link sent there is opened.`
      : `Saved, but no link went to ${fresh.address} just now. Send it again from the list later.`,
  };
}

/**
 * Sends one test alert to every channel the page has saved, and says which
 * ones took it. Uses the saved settings, not the form, so the button sits
 * next to a note saying to save first. Past the page's test emails for the
 * hour, the other channels still get theirs.
 */
export async function sendTestAlert(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { team, page } = await ownedPage(pageId, true);
  const test = await sendPageTestAlert(getDrizzle(), team, page, Date.now());
  // The delivery record under the form shows the test's rows.
  if (test.ok) {
    revalidatePath(`/app/${page.id}/settings/alerts`);
    if (page.internal && page.projectId)
      revalidatePath(onCallSettingsPath(page.projectId));
  }
  const said = pageTestMessage(test);
  return "error" in said ? said : { ok: true, message: said.message };
}

const appearanceSchema = z.object({
  accent: z
    .string()
    .trim()
    .toLowerCase()
    .transform((v) => (v === "" ? null : v))
    .pipe(z.string().regex(ACCENT_PATTERN, ACCENT_MESSAGE).nullable()),
  theme: z.enum(THEMES).catch("auto"),
  timezone: z
    .string()
    .trim()
    .transform((v) => (v === "" ? "UTC" : v))
    .refine(isTimezone, "That is not a time zone the server knows."),
  noindex: z.boolean(),
  showDeploys: z.boolean(),
  showLocations: z.boolean(),
  vendorsCount: z.boolean(),
  defaultRange: z.enum(["24h", "7d", "30d", "90d", "1y"]).catch("24h"),
  foldGroups: z.boolean(),
  overview: z.boolean(),
  overviewHidden: z.array(z.string()).nullable(),
  poweredBy: z.boolean(),
});

/**
 * The page's monitors to leave out of the list under the headline: those
 * the form offered and were not ticked. One added since the form was
 * drawn keeps what was stored. Null when none is left out.
 */
function overviewHiddenFrom(
  pageId: string,
  stored: string[] | null,
  offered: string[],
  ticked: string[],
): string[] | null {
  const was = new Set(stored ?? []);
  const asked = new Set(offered);
  const listed = new Set(ticked);
  const hidden = getDrizzle()
    .select({ id: monitor.id })
    .from(monitor)
    .where(and(eq(monitor.pageId, pageId), liveMonitor))
    .orderBy(asc(monitor.position), asc(monitor.createdAt))
    .all()
    .map((m) => m.id)
    .filter((id) => (asked.has(id) ? !listed.has(id) : was.has(id)));
  return hidden.length === 0 ? null : hidden;
}

/**
 * How the page looks: accent, theme, zone, whether search engines see it,
 * its footer links and its own CSS.
 */
export async function updateAppearance(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  const limits = serverLimits();
  // The picker offers only what the server keeps; a longer range kept from
  // before HISTORY_DAYS was lowered shows as the longest offered and stays
  // unless changed.
  const range = formData.get("defaultRange") ?? page.defaultRange;
  const parsed = appearanceSchema.safeParse({
    accent: formData.get("accent") ?? "",
    theme: formData.get("theme") ?? "auto",
    timezone: formData.get("timezone") ?? "UTC",
    noindex: formData.get("noindex") === "on",
    showDeploys: formData.get("showDeploys") === "on",
    defaultRange:
      range === clampRange(page.defaultRange, limits.historyDays)
        ? page.defaultRange
        : range,
    foldGroups: formData.get("foldGroups") === "on",
    overview: formData.get("overview") === "on",
    // The list is drawn only while the overview is on; otherwise it stays.
    overviewHidden:
      formData.get("hasOverviewList") === "1"
        ? overviewHiddenFrom(
            page.id,
            page.overviewHidden,
            formData.getAll("overviewOffered").map(String),
            formData.getAll("overviewMonitor").map(String),
          )
        : page.overviewHidden,
    // Drawn only while the poweredBy setting allows the credit; otherwise it stays.
    poweredBy:
      formData.get("hasPoweredBy") === "1"
        ? formData.get("poweredBy") === "on"
        : page.poweredBy,
    showLocations: formData.get("showLocations") === "on",
    vendorsCount:
      formData.get("hasVendors") === "1"
        ? formData.get("vendorsCount") === "on"
        : page.vendorsCount,
  });
  if (!parsed.success) return { error: firstIssue(parsed.error) };
  const css = readCustomCss(String(formData.get("customCss") ?? ""));
  if ("error" in css) return { error: css.error };
  const labels = formData.getAll("footerLabel").map(String);
  const links = readFooterLinks(
    formData
      .getAll("footerUrl")
      .map((url, i) => ({ label: labels[i] ?? "", url: String(url) })),
  );
  if ("error" in links) return { error: links.error };
  getDrizzle()
    .update(statusPage)
    .set({ ...parsed.data, customCss: css.value, footerLinks: links.value })
    .where(eq(statusPage.id, page.id))
    .run();
  bumpDataVersion();
  await audit(
    team.id,
    session.user,
    "page.changed",
    { type: "page", id: page.id, label: page.name },
    css.value === page.customCss ? "appearance" : "appearance, custom CSS",
  );
  revalidatePath(`/app/${page.id}`, "layout");
  return { ok: true, message: "Appearance saved." };
}

/** Stores the logo or the favicon from a file field. An empty field removes it. */
export async function uploadAsset(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  const kind = formData.get("kind") === "favicon" ? "favicon" : "logo";
  if (formData.get("remove") === "1") {
    deleteAsset(page.id, kind);
    await audit(
      team.id,
      session.user,
      "page.changed",
      { type: "page", id: page.id, label: page.name },
      `${kind} removed`,
    );
    bumpDataVersion();
    revalidatePath(`/app/${page.id}`, "layout");
    return {
      ok: true,
      message: `${kind === "logo" ? "Logo" : "Favicon"} removed.`,
    };
  }
  const file = formData.get("file");
  if (!(file instanceof File)) return { error: "Choose an image first." };
  const type = file.type.toLowerCase();
  const problem = assetProblem(type, file.size);
  if (problem) return { error: problem };
  const data = Buffer.from(await file.arrayBuffer());
  setAsset(page.id, kind, type, data, Date.now());
  await audit(
    team.id,
    session.user,
    "page.changed",
    { type: "page", id: page.id, label: page.name },
    `new ${kind}`,
  );
  bumpDataVersion();
  revalidatePath(`/app/${page.id}`, "layout");
  return {
    ok: true,
    message: `${kind === "logo" ? "Logo" : "Favicon"} saved.`,
  };
}

/** Ends the setup guide on a page: the owner has copied the address. */
export async function finishSetup(pageId: string): Promise<void> {
  const { page } = await ownedPage(pageId);
  if (page.setupDoneAt !== null) return;
  getDrizzle()
    .update(statusPage)
    .set({ setupDoneAt: new Date() })
    .where(eq(statusPage.id, page.id))
    .run();
  revalidatePath(`/app/${page.id}`);
}

/** Closes the alerts step on the overview, the one after the setup guide. */
export async function finishAlertStep(formData: FormData): Promise<void> {
  const pageId = String(formData.get("pageId") ?? "");
  const { page } = await ownedPage(pageId);
  if (page.alertStepDoneAt !== null) return;
  getDrizzle()
    .update(statusPage)
    .set({ alertStepDoneAt: new Date() })
    .where(eq(statusPage.id, page.id))
    .run();
  revalidatePath(`/app/${page.id}`);
}

/** Moves a monitor one place up or down in the page's order. */
export async function moveMonitor(formData: FormData): Promise<void> {
  const monitorId = String(formData.get("monitorId") ?? "");
  const direction = formData.get("direction") === "up" ? -1 : 1;
  const db = getDrizzle();
  const row = db.select().from(monitor).where(eq(monitor.id, monitorId)).get();
  if (!row) return;
  const { page } = await ownedPage(row.pageId);
  stepMonitor(db, page.id, row.id, direction);
  revalidatePath(`/app/${page.id}`, "layout");
}

/**
 * Stores a page's own hostname. It serves the page from then on, once the
 * name's DNS points at this server and the proxy in front has a
 * certificate for it (/api/domains/ask answers Caddy's on-demand TLS).
 */
export async function setCustomDomain(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  const saved = saveCustomDomain(page, String(formData.get("domain") ?? ""));
  if ("error" in saved) return { error: saved.error };
  await audit(
    team.id,
    session.user,
    "page.changed",
    { type: "page", id: page.id, label: page.name },
    saved.detail,
  );
  bumpDataVersion();
  revalidatePath(`/app/${page.id}`, "layout");
  revalidatePath("/app");
  return { ok: true, message: `${saved.domain} saved.` };
}

/** Takes the domain off the page. The hostname is free for another page after. */
export async function clearCustomDomain(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  removeCustomDomain(page.id);
  bumpDataVersion();
  revalidatePath(`/app/${page.id}`, "layout");
  revalidatePath("/app");
  await audit(
    team.id,
    session.user,
    "page.changed",
    { type: "page", id: page.id, label: page.name },
    removedDomainDetail(page),
  );
  return { ok: true, message: "Domain removed." };
}

export async function deletePage(formData: FormData): Promise<void> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  // Members run a page; only the owner and admins delete one. A member's
  // form, left open from before a role change, goes back to the settings,
  // which say so.
  if (!canManage(team)) redirect(`/app/${page.id}/settings`);
  await audit(team.id, session.user, "page.deleted", {
    type: "page",
    id: page.id,
    label: page.name,
  });
  const kept = removePage(getDrizzle(), page);
  revalidatePath("/app");
  // A project only its on-call's sources or alerts keep says so on its own screen.
  if (kept && page.projectId)
    redirect(`/app/projects/${page.projectId}?kept=on-call`);
  redirect("/app");
}

export async function addMonitor(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  const limits = serverLimits();
  const parsed = parseMonitorForm(fromFormData(formData));
  if (parsed.error !== undefined) return { error: parsed.error };
  const result = createMonitor(
    getDrizzle(),
    page,
    limits,
    parsed.values,
    Date.now(),
  );
  if ("error" in result) return { error: result.error };
  await audit(
    team.id,
    session.user,
    "monitor.created",
    { type: "monitor", id: result.monitor.id, label: result.monitor.name },
    page.name,
  );
  revalidatePath(`/app/${page.id}`, "layout");
  return { ok: true };
}

/** How many addresses one paste may add. */
const PASTE_LIMIT = 100;

/**
 * Several HTTP monitors at once, one address per line (or separated by
 * spaces or commas), each named after its host, or its host and path
 * when the host is already taken. An address already on the page, or one
 * that does not read, is skipped and named in the answer; at the server's
 * limit the rest are left, and the answer says so.
 */
export async function addMonitors(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  const limits = serverLimits();
  // One per line or space; a comma or semicolon trailing one is a list's,
  // not the address's, which may carry commas of its own (?ids=1,2).
  const lines = String(formData.get("urls") ?? "")
    .split(/\s+/)
    .map((l) => l.replace(/[,;]+$/, ""))
    .filter((l) => l !== "");
  if (lines.length === 0) return { error: "Paste one address per line." };
  if (lines.length > PASTE_LIMIT)
    return { error: `Paste at most ${PASTE_LIMIT} addresses at a time.` };
  const groupName = String(formData.get("groupName") ?? "");
  const db = getDrizzle();
  const onPage = db
    .select({ url: monitor.url, name: monitor.name })
    .from(monitor)
    .where(and(eq(monitor.pageId, page.id), liveMonitor))
    .all();
  const urls = new Set(onPage.map((m) => m.url));
  const names = new Set(onPage.map((m) => m.name.toLowerCase()));
  const added: string[] = [];
  const skipped: string[] = [];
  let full: string | null = null;
  const now = Date.now();
  for (const line of lines) {
    if (full) break;
    const parsed = parseMonitorForm({
      get: (k) =>
        k === "url"
          ? line
          : k === "type"
            ? "http"
            : k === "groupName"
              ? groupName
              : null,
    });
    if (parsed.error !== undefined) {
      skipped.push(
        `${line} (${parsed.error.replace(/\.$/, "").toLowerCase()})`,
      );
      continue;
    }
    const values = parsed.values;
    if (urls.has(values.url)) {
      skipped.push(`${line} (already on the page)`);
      continue;
    }
    // Two addresses on one host are told apart by their paths.
    if (names.has(values.name.toLowerCase())) {
      const u = new URL(values.url);
      values.name =
        `${u.hostname}${u.pathname === "/" ? "" : u.pathname}`.slice(0, 80);
    }
    const result = createMonitor(db, page, limits, values, now);
    if ("error" in result) {
      full = result.error;
      break;
    }
    urls.add(values.url);
    names.add(values.name.toLowerCase());
    added.push(values.name);
    await audit(
      team.id,
      session.user,
      "monitor.created",
      { type: "monitor", label: values.name },
      page.name,
    );
  }
  revalidatePath(`/app/${page.id}`, "layout");
  const left = lines.length - added.length - skipped.length;
  const parts = [
    added.length === 0
      ? "Nothing added."
      : `Added ${added.length === 1 ? "one monitor" : `${added.length} monitors`}.`,
    skipped.length > 0 ? `Skipped ${skipped.join(", ")}.` : "",
    full && left > 0
      ? `${full} ${left === 1 ? "One address was" : `${left} addresses were`} left out.`
      : "",
  ].filter((p) => p !== "");
  return added.length > 0
    ? { ok: true, message: parts.join(" ") }
    : { error: parts.join(" ") };
}

export async function updateMonitor(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const monitorId = String(formData.get("monitorId") ?? "");
  const db = getDrizzle();
  const row = db.select().from(monitor).where(eq(monitor.id, monitorId)).get();
  if (!row) return { error: "That monitor no longer exists." };
  const { session, team, page } = await ownedPage(row.pageId);
  // The type is pinned to the row before parsing, the way the API does it:
  // parsed under another type, the fields would not fit the saved one.
  const source = fromFormData(formData);
  const parsed = parseMonitorForm({
    get: (name) => (name === "type" ? row.type : source.get(name)),
  });
  if (parsed.error !== undefined) return { error: parsed.error };
  updateMonitorRow(db, row, parsed.values);
  await audit(
    team.id,
    session.user,
    "monitor.changed",
    { type: "monitor", id: row.id, label: parsed.values.name },
    page.name,
  );
  revalidatePath(`/app/${page.id}`, "layout");
  return { ok: true };
}

const COMPONENT_STATES = ["up", "slow", "down"] as const;

/** Sets a component's state by hand. Components have no checks to do it. */
export async function setComponentState(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const monitorId = String(formData.get("monitorId") ?? "");
  const db = getDrizzle();
  const row = db.select().from(monitor).where(eq(monitor.id, monitorId)).get();
  if (!row || row.type !== "component")
    return { error: "That component no longer exists." };
  const { session, team, page } = await ownedPage(row.pageId);
  // While the vendor gives a state, the vendor sets it. Once it cannot be
  // read, or the named component is gone, the state is the owner's again.
  if (
    row.vendorUrl &&
    vendorView(
      storedVendor(db, row.vendorUrl),
      row.vendorUrl,
      row.vendorComponent,
      Date.now(),
    ).state !== null
  )
    return { error: "This component follows its vendor's status page." };
  const wanted = String(formData.get("status") ?? "");
  const status = COMPONENT_STATES.find((s) => s === wanted);
  if (!status) return { error: "Pick a state." };
  const sqlite = getSqlite();
  const prev = getState(sqlite, row.id);
  const now = Date.now();
  setState(sqlite, {
    monitorId: row.id,
    status,
    consecutiveFails: 0,
    consecutiveSlow: 0,
    since: prev?.status === status ? prev.since : now,
  });
  if (prev?.status !== status) {
    recordComponentState(db, row.id, status, now);
    // The strip is cached per data version; it must show the change now.
    bumpDataVersion();
  }
  // Set by hand now: the vendor round must not take it back to up.
  if (row.vendorStateAt !== null)
    db.update(monitor)
      .set({ vendorStateAt: null })
      .where(eq(monitor.id, row.id))
      .run();
  await audit(
    team.id,
    session.user,
    "component.state",
    { type: "monitor", id: row.id, label: row.name },
    status,
  );
  revalidatePath(`/app/${page.id}`, "layout");
  return { ok: true, message: "State set." };
}

/** Requests a URL once, for the "Test" button. Nothing is stored. */
export async function probeUrl(
  fields: Record<string, string>,
): Promise<
  CheckOutcome | { error: string; ok: false; statusCode: null; latencyMs: 0 }
> {
  const { team } = await requireTeam();
  if (manualRunLimited(team.id))
    return {
      ok: false,
      statusCode: null,
      latencyMs: 0,
      error: "Too many tests in a row. Try again in a minute.",
    };
  const parsed = parseMonitorForm({
    get: (k) => (k === "name" ? "probe" : (fields[k] ?? null)),
  });
  if (parsed.error !== undefined)
    return { ok: false, statusCode: null, latencyMs: 0, error: parsed.error };
  const values = parsed.values;
  if (!REMOTE_TYPES.has(values.type ?? "http"))
    return {
      ok: false,
      statusCode: null,
      latencyMs: 0,
      error: "Nothing to test for this type.",
    };
  return runCheck(
    monitorSpec({
      type: values.type ?? "http",
      url: values.url,
      method: values.method ?? "GET",
      headers: values.headers ?? null,
      body: values.body ?? null,
      expectStatus: values.expectStatus ?? null,
      keyword: values.keyword ?? null,
      keywordMode: values.keywordMode ?? "present",
      port: values.port ?? null,
      dnsType: values.dnsType ?? null,
      dnsExpect: values.dnsExpect ?? null,
      warnDays: values.warnDays ?? null,
    }),
  );
}

/** Runs one check right away and records it like the scheduler would. */
export async function checkNow(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const monitorId = String(formData.get("monitorId") ?? "");
  const db = getDrizzle();
  const row = db.select().from(monitor).where(eq(monitor.id, monitorId)).get();
  if (!row) return { error: "That monitor no longer exists." };
  const { team, page } = await ownedPage(row.pageId);
  if (manualRunLimited(team.id))
    return { error: "Too many checks in a row. Try again in a minute." };
  const ran = await runMonitorNow(db, team.id, serverLimits(), row);
  if ("error" in ran) return { error: ran.error };
  revalidatePath(`/app/${page.id}`, "layout");
  return { ok: true, message: checkNowMessage(ran.latest) };
}

export async function deleteMonitor(formData: FormData): Promise<void> {
  const monitorId = String(formData.get("monitorId") ?? "");
  const db = getDrizzle();
  const row = db.select().from(monitor).where(eq(monitor.id, monitorId)).get();
  if (!row) return;
  const { session, team, page } = await ownedPage(row.pageId);
  // The same path as the API: an automatic incident on it is resolved first.
  deleteMonitorRow(db, row);
  await audit(
    team.id,
    session.user,
    "monitor.deleted",
    { type: "monitor", id: row.id, label: row.name },
    page.name,
  );
  revalidatePath(`/app/${page.id}`, "layout");
}

/** Archives a monitor: off the page, unchecked, its history kept. */
export async function archiveMonitor(formData: FormData): Promise<void> {
  const monitorId = String(formData.get("monitorId") ?? "");
  const db = getDrizzle();
  const row = db.select().from(monitor).where(eq(monitor.id, monitorId)).get();
  if (!row || row.archivedAt !== null) return;
  const { session, team, page } = await ownedPage(row.pageId);
  archiveMonitorRow(db, row, Date.now());
  await audit(
    team.id,
    session.user,
    "monitor.archived",
    { type: "monitor", id: row.id, label: row.name },
    page.name,
  );
  revalidatePath(`/app/${page.id}`, "layout");
}

/** Brings an archived monitor back, last on the page, if the limits leave room. */
export async function restoreMonitor(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const monitorId = String(formData.get("monitorId") ?? "");
  const db = getDrizzle();
  const row = db.select().from(monitor).where(eq(monitor.id, monitorId)).get();
  if (!row) return { error: "That monitor is gone." };
  const { session, team, page } = await ownedPage(row.pageId);
  const back = restoreMonitorRow(db, page, serverLimits(), row);
  if ("error" in back) return { error: back.error };
  await audit(
    team.id,
    session.user,
    "monitor.restored",
    { type: "monitor", id: row.id, label: row.name },
    page.name,
  );
  revalidatePath(`/app/${page.id}`, "layout");
  return { ok: true };
}

/**
 * Reads a vendor's status page for the add-a-vendor form: its name, its
 * state right now and the components on it, so they are picked, not typed.
 */
export async function readVendorPage(
  input: string,
): Promise<VendorLookup | { error: string }> {
  const { team } = await requireTeam();
  // Their own budget, apart from "Check now" and the test buttons: opening
  // a few edit forms must not lock those out.
  if (rateLimited(`vendor-lookup:${team.id}`, Date.now(), 4))
    return { error: "Thirty lookups a minute. Try again shortly." };
  return lookupVendorCached(input);
}

/** The most components one press of the button adds. */
const VENDOR_PICKS = 25;

/**
 * Adds one component for each part of a vendor's page that was ticked. An
 * empty tick stands for the whole page.
 */
export async function addVendorComponents(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const pageId = String(formData.get("pageId") ?? "");
  const { session, team, page } = await ownedPage(pageId);
  const limits = serverLimits();
  const vendorUrl = String(formData.get("vendorUrl") ?? "");
  const vendor = String(formData.get("vendorName") ?? "").slice(0, 60);
  const groupName = String(formData.get("groupName") ?? "");
  const picks = [...new Set(formData.getAll("pick").map(String))];
  if (picks.length === 0) return { error: "Tick what you depend on." };
  if (picks.length > VENDOR_PICKS)
    return { error: `${VENDOR_PICKS} at a time.` };
  // Every pick is read before anything is made, so a bad one stops the
  // press with nothing half done.
  const parsed = [];
  for (const pick of picks) {
    const one = parseMonitorForm({
      get: (name) =>
        ({
          name: (pick === "" ? vendor : `${vendor}: ${pick}`).slice(0, 80),
          type: "component",
          groupName,
          vendorUrl,
          vendorComponent: pick,
        })[name] ?? null,
    });
    if (one.error !== undefined) return { error: one.error };
    parsed.push(one.values);
  }
  const db = getDrizzle();
  // What the page follows already, so a second press adds nothing twice.
  const followed = new Set(
    db
      .select({ url: monitor.vendorUrl, part: monitor.vendorComponent })
      .from(monitor)
      .where(and(eq(monitor.pageId, page.id), liveMonitor))
      .all()
      .filter((m) => m.url !== null)
      .map((m) => `${m.url}\0${(m.part ?? "").trim().toLowerCase()}`),
  );
  let added = 0;
  const made: Array<{ id: string; name: string }> = [];
  let problem: string | null = null;
  try {
    for (const values of parsed) {
      const key = `${values.vendorUrl}\0${(values.vendorComponent ?? "").trim().toLowerCase()}`;
      if (followed.has(key)) continue;
      const result = createMonitor(db, page, limits, values, Date.now(), {
        readVendor: false,
      });
      if ("error" in result) {
        problem = result.error;
        break;
      }
      followed.add(key);
      made.push(result.monitor);
      added++;
    }
  } finally {
    for (const m of made)
      await audit(
        team.id,
        session.user,
        "monitor.created",
        { type: "monitor", id: m.id, label: m.name },
        page.name,
      );
    // Whatever was made gets its state and shows in the list, even when a
    // later one could not be made.
    const url = normalizeVendorUrl(vendorUrl);
    if (url !== null && added > 0)
      await refreshVendorNow(
        { db, sqlite: getSqlite(), fetch: fetchVendor },
        url,
        Date.now(),
      ).catch((err: unknown) => console.error("[vendors] read failed", err));
    revalidatePath(`/app/${page.id}`, "layout");
  }
  if (problem !== null) return { error: problem };
  if (added === 0) return { ok: true, message: "Already followed." };
  return {
    ok: true,
    message: added === 1 ? "Added." : `${added} components added.`,
  };
}
