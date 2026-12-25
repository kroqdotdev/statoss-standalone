import { pluralize } from "./format";
import type { ServerLimits } from "./server-limits";
import { and, count, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import { statusPage, type Monitor, type StatusPage } from "@/db/schema";
import { visiblePage } from "./page-visibility";
import { siteName } from "./address";
import { createPageApp } from "./apps";
import { defaultRuleWithApp } from "./issue-alerts";
import {
  dropIfEmpty,
  projectFor,
  projectRoomProblem,
  teamProject,
} from "./projects";
import { wantKeyPush } from "./errors-sync";
import { newId } from "./ids";
import { firstIssue, parseMonitorForm } from "./monitor-form";
import { createMonitor } from "./monitor-ops";
import { normalizeSlug, slugProblem } from "./slug";
import { isRange, rangesWithin, RANGES } from "./ranges";
import { generateSlug } from "./slug-generate";

/**
 * Making, changing and removing status pages, shared by the dashboard's
 * actions and the API. The checks that decide whether a thing may be done
 * live here once; each caller adds its own audit entry and its own way of
 * saying so. A refusal is a `Fail`: the words, and which kind of refusal
 * it is, so the API can pick its status.
 */

export interface Fail {
  error: string;
  code: "bad_request" | "limit_reached" | "conflict" | "unavailable";
}

const fail = (error: string, code: Fail["code"] = "bad_request"): Fail => ({
  error,
  code,
});

const emptyToNull = (v: string) => (v.trim() === "" ? null : v.trim());

/** The page form's fields, as the dashboard reads them. */
export const pageSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Give the page a name.")
    .max(80, "Keep the name to 80 characters."),
  slug: z.string().transform(normalizeSlug),
  description: z
    .string()
    .max(200, "Keep the description to 200 characters.")
    .transform(emptyToNull),
  supportUrl: z
    .string()
    .transform(emptyToNull)
    .pipe(
      z
        .string()
        .max(300, "Keep the support link to 300 characters.")
        .refine(
          (u) => /^(https?:\/\/|mailto:)/i.test(u),
          "The support link has to start with http://, https:// or mailto:.",
        )
        .nullable(),
    ),
  uptimeTarget: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : Number(v.replace(",", "."))))
    .pipe(
      z
        .number()
        .min(90, "The target has to be at least 90%.")
        .max(99.999, "The target can be at most 99.999%.")
        .nullable(),
    ),
});

// ---------------------------------------------------------------------------
// Addresses

/** Whether a page already has this address; `exceptPageId` is the page asking. */
export function slugTaken(
  db: Db,
  slug: string,
  exceptPageId?: string,
): boolean {
  const existing = db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(eq(statusPage.slug, slug))
    .get();
  return existing !== undefined && existing.id !== exceptPageId;
}

export const SLUG_TAKEN = "That address is taken. Pick another.";

/**
 * The address a page keeps after a save. For an empty request it keeps the
 * one it has. `requested` is already normalised. A different address must be well formed and free.
 */
export function pageSlugAfter(
  db: Db,
  page: Pick<StatusPage, "id" | "slug">,
  requested: string,
): Fail | { slug: string } {
  const slug = requested ? requested : page.slug;
  if (slug !== page.slug) {
    const problem = slugProblem(slug);
    if (problem) return fail(problem);
    if (slugTaken(db, slug, page.id)) return fail(SLUG_TAKEN, "conflict");
  }
  return { slug };
}

/** An assigned address: the name plus a random tail, tried again on the rare clash. */
function assignedSlug(db: Db, name: string): string {
  let slug = generateSlug(name);
  for (let i = 0; i < 5 && (slugTaken(db, slug) || slugProblem(slug)); i++)
    slug = generateSlug(name);
  return slug;
}

// ---------------------------------------------------------------------------
// Making a page

export interface NewPage {
  /** Left out, the name is taken from the address. */
  name?: string;
  /** Left out, one is made from the name. */
  slug?: string;
  /** The first monitor's address. */
  url?: string;
  /** The project it goes in; left out, a new project of its name. */
  projectId?: string;
}

/**
 * A new page, and its first monitor when an address to check is given: the
 * address is read first, so a mistake in it makes nothing. A page made past
 * the server's monitor limit has none, and `monitorError` says why.
 */
export function createStatusPage(
  db: Db,
  teamId: string,
  limits: ServerLimits,
  input: NewPage,
  now: number,
):
  | Fail
  | { page: StatusPage; monitor: Monitor | null; monitorError: string | null } {
  const address = (input.url ?? "").trim();
  const first = address
    ? parseMonitorForm({
        get: (k) => (k === "url" ? address : k === "type" ? "http" : null),
      })
    : null;
  if (first?.error !== undefined) return fail(first.error);
  const parsed = pageSchema.safeParse({
    name: (input.name ?? "").trim() || siteName(address),
    slug: input.slug ?? "",
    description: "",
    supportUrl: "",
    uptimeTarget: "",
  });
  if (!parsed.success) return fail(firstIssue(parsed.error));
  const { name } = parsed.data;
  let slug = parsed.data.slug;
  if (slug) {
    const problem = slugProblem(slug);
    if (problem) return fail(problem);
    if (slugTaken(db, slug)) return fail(SLUG_TAKEN, "conflict");
  } else {
    slug = assignedSlug(db, name);
  }

  const owned = db
    .select({ n: count() })
    .from(statusPage)
    .where(and(eq(statusPage.userId, teamId), visiblePage))
    .get();
  if ((owned?.n ?? 0) >= limits.pages)
    return fail(
      `This server allows a team ${pluralize(limits.pages, "status page")}.`,
      "limit_reached",
    );

  if (input.projectId && !teamProject(db, teamId, input.projectId))
    return fail("Pick one of the team's projects.");
  // With no project named, the page makes one of its name.
  if (!input.projectId) {
    const full = projectRoomProblem(db, teamId);
    if (full) return fail(full, "limit_reached");
  }

  const id = newId();
  const projectId = db.transaction((tx) => {
    const projectId = projectFor(
      tx,
      teamId,
      { projectId: input.projectId, name },
      now,
    );
    tx.insert(statusPage)
      .values({ id, userId: teamId, name, slug, projectId })
      .run();
    return projectId;
  });
  // A project's first page brings an app of its name, for its errors.
  const pageApp = createPageApp(
    db,
    { id, userId: teamId, name, projectId },
    now,
  );
  if (pageApp) defaultRuleWithApp(db, pageApp, now);
  wantKeyPush();
  const page = db.select().from(statusPage).where(eq(statusPage.id, id)).get();
  if (!page) throw new Error("page vanished");
  if (!first) return { page, monitor: null, monitorError: null };
  // Past the server's monitor limit, the page is made without one;
  // its Monitors tab says why.
  const made = createMonitor(db, page, limits, first.values, now);
  return "monitor" in made
    ? { page, monitor: made.monitor, monitorError: null }
    : { page, monitor: null, monitorError: made.error };
}

// ---------------------------------------------------------------------------
// Appearance

export const ACCENT_PATTERN = /^#[0-9a-f]{6}$/;
export const ACCENT_MESSAGE = "The accent has to be a colour like #187a4f.";
export const THEMES = ["auto", "light", "dark"] as const;

type PageColumns = Partial<typeof statusPage.$inferInsert>;

function truth(value: unknown, field: string): Fail | boolean {
  return typeof value === "boolean"
    ? value
    : fail(`${field} has to be true or false.`);
}

/**
 * The columns an appearance change sets, from a body that names only the
 * fields to change: accent, theme, noindex, range (the range the page
 * opens on), poweredBy, foldGroups, overview and vendorsCount.
 */
export function appearanceChanges(
  limits: ServerLimits,
  body: Record<string, unknown>,
): Fail | { changes: PageColumns } {
  const changes: PageColumns = {};
  if (body.accent !== undefined) {
    const accent =
      body.accent === null ? "" : String(body.accent).trim().toLowerCase();
    if (accent !== "" && !ACCENT_PATTERN.test(accent))
      return fail(ACCENT_MESSAGE);
    changes.accent = accent === "" ? null : accent;
  }
  if (body.theme !== undefined) {
    const theme = THEMES.find((t) => t === body.theme);
    if (!theme) return fail("theme has to be auto, light or dark.");
    changes.theme = theme;
  }
  if (body.noindex !== undefined) {
    const v = truth(body.noindex, "noindex");
    if (typeof v !== "boolean") return v;
    changes.noindex = v;
  }
  if (body.foldGroups !== undefined) {
    const v = truth(body.foldGroups, "foldGroups");
    if (typeof v !== "boolean") return v;
    changes.foldGroups = v;
  }
  if (body.overview !== undefined) {
    const v = truth(body.overview, "overview");
    if (typeof v !== "boolean") return v;
    changes.overview = v;
  }
  if (body.range !== undefined) {
    if (!isRange(body.range))
      return fail(`range has to be one of ${Object.keys(RANGES).join(", ")}.`);
    const offered = rangesWithin(limits.historyDays).map((r) => r.key);
    if (!offered.includes(body.range))
      return fail(
        `This server keeps ${limits.historyDays} days of history: range has to be ${offered.join(" or ")}.`,
        "limit_reached",
      );
    changes.defaultRange = body.range;
  }
  if (body.poweredBy !== undefined) {
    const v = truth(body.poweredBy, "poweredBy");
    if (typeof v !== "boolean") return v;
    changes.poweredBy = v;
  }
  if (body.vendorsCount !== undefined) {
    const v = truth(body.vendorsCount, "vendorsCount");
    if (typeof v !== "boolean") return v;
    changes.vendorsCount = v;
  }
  return { changes };
}

/** The fields appearanceChanges reads. */
export const APPEARANCE_FIELDS = [
  "accent",
  "theme",
  "noindex",
  "range",
  "poweredBy",
  "foldGroups",
  "overview",
  "vendorsCount",
] as const;

/**
 * The monitors to leave out of the list under the headline, from the ids
 * asked for: each has to be one of the page's monitors. An id already
 * stored for a monitor since archived or deleted is dropped, so a page
 * read and sent back is taken as it is. Every monitor listed is null.
 */
export function overviewHiddenChoice(
  asked: unknown,
  monitorIds: string[],
  stored: string[] | null,
): Fail | { value: string[] | null } {
  if (asked === null) return { value: null };
  if (!Array.isArray(asked) || asked.some((v) => typeof v !== "string"))
    return fail("overviewHidden has to be a list of monitor ids, or null.");
  const known = new Set(monitorIds);
  const was = new Set(stored ?? []);
  const unknown = (asked as string[]).find(
    (id) => !known.has(id) && !was.has(id),
  );
  if (unknown !== undefined)
    return fail(`${unknown} is not a monitor on this page.`);
  const value = monitorIds.filter((id) => (asked as string[]).includes(id));
  return { value: value.length === 0 ? null : value };
}

// ---------------------------------------------------------------------------
// Removing a page

/**
 * Deletes a page with everything under it, and its hostname at the edge.
 * Says why its project stays, when only its on-call's sources or alerts keep it
 * (dropIfEmpty); null otherwise.
 */
export function removePage(db: Db, page: StatusPage): string | null {
  return db.transaction((tx) => {
    tx.delete(statusPage).where(eq(statusPage.id, page.id)).run();
    // Its apps stay in the project, showing on no page. With none, the
    // last thing out of the project takes the project with it.
    return dropIfEmpty(tx, page.projectId);
  });
}
