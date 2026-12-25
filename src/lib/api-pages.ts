import { serverLimits } from "./server-limits";
import { and, asc, count, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import {
  monitor as monitorTable,
  pageViewer,
  statusPage,
  type StatusPage,
} from "@/db/schema";
import {
  ApiError,
  callerPage,
  monitorResource,
  pageResource,
  requireWrite,
  type Caller,
} from "./api";
import { auditKey } from "./audit";
import { bumpDataVersion } from "./data-version";
import { EMAIL_HINT, EMAIL_SHAPE } from "./email-shape";
import { isTimezone } from "./format";
import {
  homePlaceChoice,
  latencyChoice,
  uptimeRegionsChoice,
} from "./locations";
import { liveMonitor } from "./monitor-live";
import { personTeam } from "./oauth";
import {
  accessView,
  addPageViewer,
  removePagePassword,
  saveAccess,
  signOutPageViewers,
  viewerRoom,
} from "./page-access-ops";
import {
  assetProblem,
  assetStamps,
  deleteAsset,
  MAX_ASSET_BYTES,
  setAsset,
  type AssetKind,
} from "./page-assets";
import {
  domainView,
  removeCustomDomain,
  removedDomainDetail,
  saveCustomDomain,
} from "./page-domain";
import {
  APPEARANCE_FIELDS,
  appearanceChanges,
  createStatusPage,
  overviewHiddenChoice,
  pageSlugAfter,
  removePage,
  type Fail,
} from "./page-ops";
import { readCustomCss, readFooterLinks } from "./page-customization";
import { normalEmail } from "./page-viewers";
import { pageUrl } from "./pages";
import { normalizeSlug } from "./slug";
import { movePage, teamProject } from "./projects";
import { canManage } from "./teams";

/**
 * What the API does to a status page itself: make one, change it, set its
 * logo, own domain and access, delete it. The REST routes and the MCP tools
 * both call these, and each goes through the same rules the dashboard
 * does (src/lib/page-ops.ts and its neighbours), with the same audit entry.
 */

const STATUS = {
  bad_request: 400,
  limit_reached: 422,
  conflict: 409,
  unavailable: 503,
} as const;

/** A refusal from the shared page rules, as the API says it. */
export function refusal(f: { error: string; code: Fail["code"] }): ApiError {
  return new ApiError(STATUS[f.code], f.error, f.code);
}

const bad = (message: string) => new ApiError(400, message, "bad_request");

function text(value: unknown, field: string): string {
  if (typeof value !== "string") throw bad(`${field} has to be a string.`);
  return value;
}

/** A list of strings out of a body, or undefined when it is left out. */
function strings(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string"))
    throw bad(`${field} has to be a list of strings.`);
  return value;
}

// ---------------------------------------------------------------------------
// Who may do what

/**
 * Whether the person behind a key or token can manage the team: its owner
 * or an admin. A token writes only for such a person already. A key is the
 * person's who made it, as the team looks now: one made by a member who was
 * an admin then cannot delete pages. A key from before keys named their
 * maker belongs to the owner.
 */
export function callerCanManage(caller: Caller): boolean {
  if (caller.oauth) return caller.write;
  const maker = caller.key.createdBy;
  if (maker === null || maker === caller.userId) return true;
  const team = personTeam(getDrizzle(), maker, caller.userId);
  return team !== undefined && canManage(team);
}

/** Pages are made by a key that reaches every page, never by one held to a page or an app. */
export function reachesEveryPage(caller: Caller): boolean {
  return caller.key.pageId === null && !caller.oauth?.appId;
}

// ---------------------------------------------------------------------------
// Making a page

/** Makes a page, and its first monitor when `url` is given. */
export function createPageFor(
  caller: Caller,
  request: Request | null,
  body: Record<string, unknown>,
) {
  requireWrite(caller);
  if (!reachesEveryPage(caller))
    throw new ApiError(
      403,
      "This key reaches one page, so it cannot make pages. Use a key for every page.",
      "out_of_reach",
    );
  const limits = serverLimits();
  const name = body.name === undefined ? undefined : text(body.name, "name");
  const slug = body.slug === undefined ? undefined : text(body.slug, "slug");
  const url = body.url === undefined ? undefined : text(body.url, "url");
  const projectId =
    body.projectId === undefined || body.projectId === null
      ? undefined
      : text(body.projectId, "projectId");
  const made = createStatusPage(
    getDrizzle(),
    caller.userId,
    limits,
    { name, slug, url, projectId },
    Date.now(),
  );
  if ("error" in made) throw refusal(made);
  const { page, monitor, monitorError } = made;
  auditKey(caller, request, "page.created", {
    type: "page",
    id: page.id,
    label: page.name,
  });
  if (monitor)
    auditKey(
      caller,
      request,
      "monitor.created",
      { type: "monitor", id: monitor.id, label: monitor.name },
      page.name,
    );
  return {
    page: pageResource(page),
    monitor: monitor ? monitorResource(monitor, caller) : null,
    ...(monitorError ? { monitorError } : {}),
  };
}

// ---------------------------------------------------------------------------
// Changing a page

type PageColumns = Partial<typeof statusPage.$inferInsert>;

/** Every field a page change takes, in the order its error message lists them. */
export const PAGE_FIELDS = [
  "name",
  "slug",
  "description",
  "supportUrl",
  "uptimeTarget",
  "timezone",
  "showDeploys",
  "showLocations",
  "latencyLocations",
  "homePlaces",
  "uptimeRegions",
  "projectId",
  "overviewHidden",
  "customCss",
  "footerLinks",
  ...APPEARANCE_FIELDS,
] as const;

/**
 * Changes a page: its words, its address, how it looks. A field left out
 * keeps its value. The old address
 * is free for anyone once this is saved.
 */
export function patchPage(
  caller: Caller,
  request: Request | null,
  pageId: string,
  body: Record<string, unknown>,
) {
  requireWrite(caller);
  const page = callerPage(caller, pageId);
  const limits = serverLimits();
  const db = getDrizzle();
  const changes: PageColumns = {};
  // The project is moved after the rest is saved, with the apps on the page.
  let moveTo: string | undefined;
  if (body.projectId !== undefined) {
    moveTo = text(body.projectId, "projectId");
    if (moveTo !== page.projectId) {
      if (caller.key.pageId !== null || caller.oauth?.appId)
        throw new ApiError(
          403,
          "This key reaches one page, so it cannot move it to another project. Use a key for every page.",
          "out_of_reach",
        );
      if (!teamProject(db, page.userId, moveTo))
        throw bad("Pick one of the team's projects.");
    } else moveTo = undefined;
  }
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name === "" || name.length > 80)
      throw bad("name has to be 1 to 80 characters.");
    changes.name = name;
  }
  if (body.slug !== undefined) {
    const wanted = normalizeSlug(text(body.slug, "slug"));
    if (wanted === "")
      throw bad(
        "slug has to be 3 to 40 characters: lowercase letters, digits and hyphens.",
      );
    const chosen = pageSlugAfter(db, page, wanted);
    if ("error" in chosen) throw refusal(chosen);
    if (chosen.slug !== page.slug) changes.slug = chosen.slug;
  }
  if (body.description !== undefined) {
    const d = body.description === null ? "" : String(body.description).trim();
    if (d.length > 200) throw bad("description can be at most 200 characters.");
    changes.description = d === "" ? null : d;
  }
  if (body.supportUrl !== undefined) {
    const u = body.supportUrl === null ? "" : String(body.supportUrl).trim();
    if (u !== "" && (u.length > 300 || !/^(https?:\/\/|mailto:)/i.test(u)))
      throw bad(
        "supportUrl has to start with http://, https:// or mailto:, in at most 300 characters.",
      );
    changes.supportUrl = u === "" ? null : u;
  }
  if (body.uptimeTarget !== undefined) {
    if (body.uptimeTarget === null) changes.uptimeTarget = null;
    else {
      const t = Number(body.uptimeTarget);
      if (!Number.isFinite(t) || t < 90 || t > 99.999)
        throw bad("uptimeTarget has to be between 90 and 99.999.");
      changes.uptimeTarget = t;
    }
  }
  if (body.timezone !== undefined) {
    const tz = String(body.timezone).trim() || "UTC";
    if (!isTimezone(tz)) throw bad("timezone is not a zone the server knows.");
    changes.timezone = tz;
  }
  if (body.showDeploys !== undefined) {
    if (typeof body.showDeploys !== "boolean")
      throw bad("showDeploys has to be true or false.");
    changes.showDeploys = body.showDeploys;
  }
  if (body.showLocations !== undefined) {
    if (typeof body.showLocations !== "boolean")
      throw bad("showLocations has to be true or false.");
    changes.showLocations = body.showLocations;
  }
  if (body.latencyLocations !== undefined) {
    if (body.latencyLocations === null) changes.latencyLocations = null;
    else {
      const names = body.latencyLocations;
      if (!Array.isArray(names) || names.some((n) => typeof n !== "string"))
        throw bad(
          "latencyLocations has to be a list of region names, or null for this box's region.",
        );
      const choice = latencyChoice(names as string[]);
      if ("error" in choice) throw bad(choice.error);
      changes.latencyLocations = choice.value;
    }
  }
  if (body.homePlaces !== undefined) {
    if (body.homePlaces === null) changes.homePlaces = null;
    else {
      const names = body.homePlaces;
      if (!Array.isArray(names) || names.some((n) => typeof n !== "string"))
        throw bad(
          "homePlaces has to be a list of place names, or null for every region's fastest.",
        );
      const choice = homePlaceChoice(names as string[]);
      if ("error" in choice) throw bad(choice.error);
      changes.homePlaces = choice.value;
    }
  }
  if (body.uptimeRegions !== undefined) {
    if (body.uptimeRegions === null) changes.uptimeRegions = null;
    else {
      const names = body.uptimeRegions;
      if (!Array.isArray(names) || names.some((n) => typeof n !== "string"))
        throw bad(
          "uptimeRegions has to be a list of region names, or null for all.",
        );
      const choice = uptimeRegionsChoice(names as string[]);
      if ("error" in choice) throw bad(choice.error);
      changes.uptimeRegions = choice.value;
    }
  }
  if (body.overviewHidden !== undefined) {
    const ids = db
      .select({ id: monitorTable.id })
      .from(monitorTable)
      .where(and(eq(monitorTable.pageId, page.id), liveMonitor))
      .orderBy(asc(monitorTable.position), asc(monitorTable.createdAt))
      .all()
      .map((m) => m.id);
    const choice = overviewHiddenChoice(
      body.overviewHidden,
      ids,
      page.overviewHidden,
    );
    if ("error" in choice) throw refusal(choice);
    changes.overviewHidden = choice.value;
  }
  if (body.customCss !== undefined) {
    const css = readCustomCss(
      body.customCss === null ? "" : text(body.customCss, "customCss"),
    );
    if ("error" in css) throw bad(css.error);
    changes.customCss = css.value;
  }
  if (body.footerLinks !== undefined) {
    const rows = body.footerLinks;
    if (
      !Array.isArray(rows) ||
      rows.some(
        (r) => typeof r?.label !== "string" || typeof r?.url !== "string",
      )
    )
      throw bad(
        "footerLinks has to be a list of links, each with a label and a url.",
      );
    const links = readFooterLinks(rows);
    if ("error" in links) throw bad(links.error);
    changes.footerLinks = links.value;
  }
  if (APPEARANCE_FIELDS.some((f) => body[f] !== undefined)) {
    const looks = appearanceChanges(limits, body);
    if ("error" in looks) throw refusal(looks);
    Object.assign(changes, looks.changes);
  }
  if (Object.keys(changes).length === 0 && moveTo === undefined) {
    if (body.projectId !== undefined) return pageResource(page);
    throw bad(`Nothing to change. Send ${listOf(PAGE_FIELDS)}.`);
  }
  if (Object.keys(changes).length > 0)
    db.update(statusPage).set(changes).where(eq(statusPage.id, page.id)).run();
  if (moveTo !== undefined) {
    const moved = movePage(db, page.userId, page.id, moveTo);
    if ("error" in moved) throw bad(moved.error);
    changes.projectId = moveTo;
  }
  auditKey(
    caller,
    request,
    "page.changed",
    { type: "page", id: page.id, label: changes.name ?? page.name },
    Object.keys(changes)
      .map((k) =>
        k === "slug"
          ? `address ${page.slug} to ${changes.slug}`
          : k === "defaultRange"
            ? "range"
            : k,
      )
      .join(", "),
  );
  bumpDataVersion();
  const fresh = db
    .select()
    .from(statusPage)
    .where(eq(statusPage.id, page.id))
    .get();
  return pageResource(fresh ?? page);
}

/** "a, b or c". */
function listOf(names: readonly string[]): string {
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

// ---------------------------------------------------------------------------
// Logo and favicon

/** The image in a request: its type and its bytes, within the size a page keeps. */
async function readImage(
  request: Request,
): Promise<{ type: string; data: Buffer }> {
  const type = (request.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const early = assetProblem(type, 1);
  if (early) throw bad(early);
  const announced = Number(request.headers.get("content-length") ?? 0);
  if (announced > MAX_ASSET_BYTES) throw bad(assetProblem(type, announced)!);
  // Read no further than the limit, whatever the length header said.
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ASSET_BYTES) {
      await reader.cancel();
      throw bad(assetProblem(type, size)!);
    }
    chunks.push(value);
  }
  if (size === 0)
    throw bad(
      "Send the image as the body of the request, with its Content-Type.",
    );
  return { type, data: Buffer.concat(chunks) };
}

/** Sets the logo or the favicon from the request's body. */
export async function putPageAsset(
  caller: Caller,
  request: Request,
  pageId: string,
  kind: AssetKind,
) {
  requireWrite(caller);
  const page = callerPage(caller, pageId);
  const { type, data } = await readImage(request);
  const now = Date.now();
  setAsset(page.id, kind, type, data, now);
  auditKey(
    caller,
    request,
    "page.changed",
    { type: "page", id: page.id, label: page.name },
    `new ${kind}`,
  );
  bumpDataVersion();
  const base = pageUrl(page).replace(/\/$/, "");
  return {
    kind,
    url: `${base}/${kind}?v=${assetStamps(page.id)[kind] ?? now}`,
    contentType: type,
    bytes: data.length,
    updatedAt: new Date(now).toISOString(),
  };
}

/** Takes the logo or the favicon off the page. */
export function removePageAsset(
  caller: Caller,
  request: Request | null,
  pageId: string,
  kind: AssetKind,
): void {
  requireWrite(caller);
  const page = callerPage(caller, pageId);
  if (assetStamps(page.id)[kind] === undefined) return;
  deleteAsset(page.id, kind);
  auditKey(
    caller,
    request,
    "page.changed",
    { type: "page", id: page.id, label: page.name },
    `${kind} removed`,
  );
  bumpDataVersion();
}

// ---------------------------------------------------------------------------
// The page's own domain

/** Saves the hostname; the page is served there from then on. */
export async function setPageDomain(
  caller: Caller,
  request: Request | null,
  pageId: string,
  body: Record<string, unknown>,
) {
  requireWrite(caller);
  const page = callerPage(caller, pageId);
  if (typeof body.domain !== "string")
    throw bad("domain has to be a hostname such as status.example.com.");
  const saved = saveCustomDomain(page, body.domain);
  if ("error" in saved) throw refusal(saved);
  auditKey(
    caller,
    request,
    "page.changed",
    { type: "page", id: page.id, label: page.name },
    saved.detail,
  );
  return { domain: domainView(reread(page)) };
}

/** Takes the domain off the page. */
export function clearPageDomain(
  caller: Caller,
  request: Request | null,
  pageId: string,
): void {
  requireWrite(caller);
  const page = callerPage(caller, pageId);
  if (!page.customDomain) return;
  removeCustomDomain(page.id);
  auditKey(
    caller,
    request,
    "page.changed",
    { type: "page", id: page.id, label: page.name },
    removedDomainDetail(page),
  );
}

function reread(page: StatusPage): StatusPage {
  return (
    getDrizzle()
      .select()
      .from(statusPage)
      .where(eq(statusPage.id, page.id))
      .get() ?? page
  );
}

// ---------------------------------------------------------------------------
// Deleting a page

/**
 * Deletes a page with its monitors, history, incidents and subscribers.
 * Only the team's owner and admins do it, and only with `confirm` set to
 * the page's address; without it, says what would go and changes nothing.
 */
export function removePageFor(
  caller: Caller,
  request: Request | null,
  pageId: string,
  confirm: unknown,
) {
  requireWrite(caller);
  const page = callerPage(caller, pageId);
  if (!callerCanManage(caller))
    throw new ApiError(
      403,
      "Only the team's owner and admins delete pages.",
      "forbidden",
    );
  if (confirm !== undefined && confirm !== null && confirm !== page.slug)
    throw bad(`confirm has to be the page's address, ${page.slug}.`);
  const db = getDrizzle();
  if (confirm !== page.slug) {
    const monitors =
      db
        .select({ n: count() })
        .from(monitorTable)
        .where(eq(monitorTable.pageId, page.id))
        .get()?.n ?? 0;
    return {
      done: false,
      confirm: true,
      summary: `Deleting ${page.name} removes its ${monitors === 1 ? "monitor" : `${monitors} monitors`}, their history, its incidents and its subscribers, and frees the address ${page.slug}. Send "confirm": "${page.slug}" to go ahead.`,
      page: pageResource(page),
      monitors,
    };
  }
  const removed = pageResource(page);
  auditKey(caller, request, "page.deleted", {
    type: "page",
    id: page.id,
    label: page.name,
  });
  removePage(db, page);
  return { done: true, removed };
}

// ---------------------------------------------------------------------------
// Who can open the page

/**
 * Who can open a page. A password or its hash is never in it. The list of
 * people (addresses and last sign-ins) goes to a caller that can write; a
 * read caller gets the rest.
 */
export function getPageAccess(caller: Caller, pageId: string) {
  const page = callerPage(caller, pageId);
  return accessView(getDrizzle(), page, caller.write);
}

export const ACCESS_FIELDS = [
  "private",
  "password",
  "viewerDomains",
  "viewerNetworks",
  "addViewers",
  "removeViewers",
  "signOutViewers",
] as const;

/**
 * Changes who can open a page: private on or off with the email domains
 * and networks it allows, a shared password, the people
 * on a private page's list, and signing every viewer out.
 */
export async function patchPageAccess(
  caller: Caller,
  request: Request | null,
  pageId: string,
  body: Record<string, unknown>,
) {
  requireWrite(caller);
  const first = callerPage(caller, pageId);
  if (!ACCESS_FIELDS.some((f) => body[f] !== undefined))
    throw bad(`Nothing to change. Send ${listOf(ACCESS_FIELDS)}.`);
  const db = getDrizzle();
  const target = { type: "page", id: first.id, label: first.name };

  if (body.private !== undefined && typeof body.private !== "boolean")
    throw bad("private has to be true or false.");
  const on = body.private ?? first.isPrivate;
  if (
    body.password !== undefined &&
    body.password !== null &&
    typeof body.password !== "string"
  )
    throw bad("password has to be a string, or null to take it away.");
  if (body.password === "")
    throw bad(
      "password has to be 6 to 200 characters, or null to take it away.",
    );
  if (typeof body.password === "string" && on)
    throw bad(
      "A private page has no password. Send private false together with the password.",
    );
  const domains = strings(body.viewerDomains, "viewerDomains");
  const networks = strings(body.viewerNetworks, "viewerNetworks");
  if (!on && (domains !== undefined || networks !== undefined))
    throw bad("viewerDomains and viewerNetworks belong to a private page.");
  const add = strings(body.addViewers, "addViewers");
  const remove = strings(body.removeViewers, "removeViewers");
  if ((add?.length ?? 0) > 100 || (remove?.length ?? 0) > 100)
    throw bad("Add or remove at most 100 people at a time.");
  for (const email of add ?? [])
    if (!EMAIL_SHAPE.test(normalEmail(email)) || email.length > 254)
      throw bad(`${email}: ${EMAIL_HINT}`);
  if (
    body.signOutViewers !== undefined &&
    typeof body.signOutViewers !== "boolean"
  )
    throw bad("signOutViewers has to be true or false.");

  // Everything that can be refused is asked before anything is saved, so a
  // refused request changes nothing.
  const full = viewerRoom(db, first, add ?? []);
  if (full) throw refusal(full);

  let changed = false;
  if (
    body.private !== undefined ||
    domains !== undefined ||
    networks !== undefined ||
    typeof body.password === "string"
  ) {
    const saved = saveAccess(db, first, {
      on,
      domains: domains?.join("\n"),
      networks: networks?.join("\n"),
      password: typeof body.password === "string" ? body.password : "",
    });
    if ("error" in saved) throw refusal(saved);
    if (!("unchanged" in saved)) {
      changed = true;
      auditKey(caller, request, "page.changed", target, saved.said.join(", "));
    }
  }
  if (body.password === null && reread(first).passwordHash !== null) {
    removePagePassword(db, first.id);
    changed = true;
    auditKey(caller, request, "page.changed", target, "password removed");
  }
  for (const email of add ?? []) {
    const added = await addPageViewer(db, caller.userId, reread(first), email);
    if ("error" in added) throw refusal(added);
    if (!added.added) continue;
    changed = true;
    auditKey(
      caller,
      request,
      "viewer.added",
      { type: "viewer", label: added.email },
      first.name,
    );
  }
  for (const email of remove ?? []) {
    const gone = normalEmail(email);
    const removed = db
      .delete(pageViewer)
      .where(and(eq(pageViewer.pageId, first.id), eq(pageViewer.email, gone)))
      .run().changes;
    if (removed === 0) continue;
    changed = true;
    auditKey(
      caller,
      request,
      "viewer.removed",
      { type: "viewer", label: gone },
      first.name,
    );
  }
  if (body.signOutViewers === true) {
    signOutPageViewers(db, first.id);
    changed = true;
    auditKey(caller, request, "viewers.signed-out", target);
  }
  if (changed) bumpDataVersion();
  const page = reread(first);
  return accessView(db, page, true);
}
