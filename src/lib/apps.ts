import { randomBytes } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { type Db } from "@/db";
import {
  app,
  appEnvironment,
  appKey,
  appNum,
  appStar,
  statusPage,
  type App,
  type AppKey,
} from "@/db/schema";
import { visiblePage } from "./page-visibility";
import { cleanRepository } from "./agent-links";
import {
  cleanAppShare,
  cleanKeyRate,
  cleanWebsites,
  KEY_RATE_DEFAULT,
} from "./dsn-protection";
import { env } from "./env";
import { newId } from "./ids";
import {
  dropIfEmpty,
  projectFor,
  projectRoomProblem,
  teamProject,
} from "./projects";

/**
 * Apps: one per service that sends errors, like a Sentry project. Each has
 * DSN keys, the environments its events name, and may show on a status
 * page. Every page made in the dashboard gets one, so a team with one page
 * sees one app.
 */

export const APP_NAME_MAX = 80;
export const MAX_APPS = 100;
export const MAX_KEYS = 10;

export interface Platform {
  id: string;
  name: string;
  /** What installs the SDK: @statoss/sdk for JavaScript, Sentry's SDK elsewhere. */
  install: string;
  /** The SDK as the setup page names it. */
  sdk: string;
  /** The snippet, with DSN where the DSN goes. */
  snippet: string;
}

/** The platforms onboarding offers, most asked for first. */
export const PLATFORMS: Platform[] = [
  {
    id: "javascript",
    name: "Browser JavaScript",
    install: "npm install @statoss/sdk",
    sdk: "@statoss/sdk",
    snippet: `import * as StatOSS from "@statoss/sdk";

StatOSS.init({
  dsn: "DSN",
  environment: "production",
});`,
  },
  {
    id: "node",
    name: "Node.js",
    install: "npm install @statoss/sdk",
    sdk: "@statoss/sdk",
    snippet: `const StatOSS = require("@statoss/sdk");

StatOSS.init({
  dsn: "DSN",
  environment: process.env.NODE_ENV,
});`,
  },
  {
    id: "nextjs",
    name: "Next.js",
    install: "npm install @statoss/sdk",
    sdk: "@statoss/sdk",
    snippet: `// instrumentation.ts
import * as StatOSS from "@statoss/sdk";
import type { Instrumentation } from "next";

export function register() {
  StatOSS.init({
    dsn: "DSN",
    environment: process.env.NODE_ENV,
  });
}

export const onRequestError: Instrumentation.onRequestError = async (error) => {
  StatOSS.captureException(error);
  await StatOSS.flush(2000);
};

// instrumentation-client.ts
import * as StatOSS from "@statoss/sdk";

StatOSS.init({ dsn: "DSN" });`,
  },
  {
    id: "react",
    name: "React",
    install: "npm install @statoss/sdk",
    sdk: "@statoss/sdk",
    snippet: `import * as StatOSS from "@statoss/sdk";

StatOSS.init({
  dsn: "DSN",
  environment: import.meta.env.MODE,
});`,
  },
  {
    id: "python",
    name: "Python",
    install: "pip install sentry-sdk",
    sdk: "the Sentry SDK",
    snippet: `import sentry_sdk

sentry_sdk.init(
    dsn="DSN",
    environment="production",
)`,
  },
  {
    id: "go",
    name: "Go",
    install: "go get github.com/getsentry/sentry-go",
    sdk: "the Sentry SDK",
    snippet: `err := sentry.Init(sentry.ClientOptions{
	Dsn:         "DSN",
	Environment: "production",
})`,
  },
  {
    id: "php",
    name: "PHP",
    install: "composer require sentry/sentry",
    sdk: "the Sentry SDK",
    snippet: `\\Sentry\\init([
    'dsn' => 'DSN',
    'environment' => 'production',
]);`,
  },
  {
    id: "ruby",
    name: "Ruby",
    install: "gem install sentry-ruby",
    sdk: "the Sentry SDK",
    snippet: `Sentry.init do |config|
  config.dsn = "DSN"
  config.environment = "production"
end`,
  },
  {
    id: "rust",
    name: "Rust",
    install: "cargo add statoss",
    sdk: "statoss",
    snippet: `let _statoss = statoss::init(
    statoss::Options::new()
        .dsn("DSN")
        .release(statoss::release_name!())
        .environment("production"),
);`,
  },
];

export function platformOf(id: string | null): Platform | undefined {
  return PLATFORMS.find((p) => p.id === id);
}

/** Where apps send errors and logs: INTAKE_URL, or this server's own address. */
function ingestUrl(): URL {
  return new URL(env.intakeUrl);
}

/** Its host, with the port when it has one, as the docs and the DSN name it. */
export function ingestHost(): string {
  return ingestUrl().host;
}

export function dsnFor(a: Pick<App, "num">, key: string): string {
  return `${ingestUrl().protocol}//${key}@${ingestHost()}/${a.num}`;
}

/** A pasted DSN's key and app number, or null when it is not one of ours. */
export function readDsn(text: string): { key: string; num: number } | null {
  const m =
    /^\s*https?:\/\/([0-9a-f]{32})(?::[^@]*)?@([^/\s]+)\/(\d+)\s*$/i.exec(text);
  if (!m) return null;
  return { key: m[1].toLowerCase(), num: Number(m[3]) };
}

/** A team's app a DSN names, if the key is live and the number matches. */
export function appByDsn(
  db: Db,
  teamId: string,
  text: string,
): App | undefined {
  const read = readDsn(text);
  if (!read) return undefined;
  const row = db
    .select({ a: app })
    .from(appKey)
    .innerJoin(app, eq(app.id, appKey.appId))
    .where(
      and(
        eq(appKey.key, read.key),
        isNull(appKey.revokedAt),
        eq(app.teamId, teamId),
        eq(app.num, read.num),
      ),
    )
    .get();
  return row?.a;
}

export function teamApps(db: Db, teamId: string): App[] {
  return db
    .select()
    .from(app)
    .where(eq(app.teamId, teamId))
    .orderBy(asc(app.name), asc(app.createdAt))
    .all();
}

export function teamApp(db: Db, teamId: string, id: string): App | undefined {
  return db
    .select()
    .from(app)
    .where(and(eq(app.id, id), eq(app.teamId, teamId)))
    .get();
}

function newKey(): string {
  return randomBytes(16).toString("hex");
}

/** "Checkout API" as "checkout-api". */
export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return s || "app";
}

function freeSlug(db: Db, teamId: string, name: string): string {
  const base = slugify(name);
  const taken = new Set(
    db
      .select({ slug: app.slug })
      .from(app)
      .where(eq(app.teamId, teamId))
      .all()
      .map((r) => r.slug),
  );
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

function nameProblem(name: string): string | null {
  if (name === "") return "Give it a name.";
  if (name.length > APP_NAME_MAX)
    return `Keep the name to ${APP_NAME_MAX} characters.`;
  return null;
}

/**
 * Why an app's name or platform will not do, or null: what createApp
 * checks before it looks at the team, so an agent's draft is held to the
 * same rule (src/lib/agent-draft.ts).
 */
export function appInputProblem(input: {
  name: string;
  platform?: string | null;
}): string | null {
  const problem = nameProblem(input.name.trim());
  if (problem) return problem;
  if (input.platform && !platformOf(input.platform))
    return `Pick a platform from the list: ${PLATFORMS.map((p) => p.id).join(", ")}.`;
  return null;
}

/** Makes an app with one key, in one go. */
export function createApp(
  db: Db,
  teamId: string,
  input: {
    name: string;
    platform?: string | null;
    pageId?: string | null;
    /**
     * The project it goes in. Left out: the project of the page it shows
     * on, or a new project of its name.
     */
    projectId?: string | null;
    /** owner/name or a GitHub address; empty or left out is none. */
    repository?: string | null;
  },
  now: number,
): { app: App; key: string } | { error: string } {
  const name = input.name.trim();
  const problem = appInputProblem(input);
  if (problem) return { error: problem };
  const repo = cleanRepository(input.repository ?? "");
  if ("error" in repo) return repo;
  if (teamApps(db, teamId).length >= MAX_APPS)
    return { error: `Keep at most ${MAX_APPS} apps.` };
  const page = input.pageId
    ? db
        .select({ id: statusPage.id, projectId: statusPage.projectId })
        .from(statusPage)
        .where(
          and(
            eq(statusPage.id, input.pageId),
            eq(statusPage.userId, teamId),
            visiblePage,
          ),
        )
        .get()
    : undefined;
  if (input.pageId && !page)
    return { error: "Pick one of the team's status pages." };
  if (input.projectId && !teamProject(db, teamId, input.projectId))
    return { error: "Pick one of the team's projects." };
  // An app shows on a page of its own project.
  if (input.projectId && page?.projectId && page.projectId !== input.projectId)
    return { error: "That status page is in another project." };
  // With no project named and none to take from its page, it makes one.
  if (!input.projectId && !page?.projectId) {
    const full = projectRoomProblem(db, teamId);
    if (full) return { error: full };
  }
  const id = newId();
  const key = newKey();
  db.transaction((tx) => {
    const projectId = projectFor(
      tx,
      teamId,
      { projectId: input.projectId, pageId: input.pageId, name },
      now,
    );
    const { num } = tx
      .insert(appNum)
      .values({ appId: id })
      .returning({ num: appNum.num })
      .get();
    tx.insert(app)
      .values({
        id,
        teamId,
        num,
        name,
        slug: freeSlug(tx, teamId, name),
        platform: input.platform ?? null,
        pageId: input.pageId ?? null,
        projectId,
        repository: repo.repository,
        createdAt: now,
      })
      .run();
    tx.insert(appKey)
      .values({ key, appId: id, label: "Default", createdAt: now })
      .run();
  });
  return { app: teamApp(db, teamId, id)!, key };
}

/**
 * The app a new status page gets, named after it: the first page of a
 * project brings its app; a page added to a project that has one does not.
 */
export function createPageApp(
  db: Db,
  page: {
    id: string;
    userId: string;
    name: string;
    projectId?: string | null;
  },
  now: number,
): App | undefined {
  if (
    page.projectId &&
    db
      .select({ id: app.id })
      .from(app)
      .where(eq(app.projectId, page.projectId))
      .get()
  )
    return undefined;
  const made = createApp(
    db,
    page.userId,
    { name: page.name, pageId: page.id },
    now,
  );
  if ("error" in made) {
    console.error("[apps] no app for the new page", page.id, made.error);
    return undefined;
  }
  return made.app;
}

export const SLUG_MAX = 40;

/** Why a slug the owner typed will not do, or null. */
function slugProblem(db: Db, a: App, slug: string): string | null {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > SLUG_MAX)
    return `Use lowercase letters, digits and dashes, up to ${SLUG_MAX}.`;
  const taken = db
    .select({ id: app.id })
    .from(app)
    .where(and(eq(app.teamId, a.teamId), eq(app.slug, slug)))
    .get();
  return taken && taken.id !== a.id ? "Another app has that slug." : null;
}

export function updateApp(
  db: Db,
  a: App,
  input: {
    name: string;
    slug?: string;
    platform: string | null;
    pageId: string | null;
    /** Percent of the team's monthly errors; left out, what it was. */
    errorsShare?: number;
    /** owner/name or a GitHub address, empty or null for none; left out, what it was. */
    repository?: string | null;
  },
): string | null {
  const name = input.name.trim();
  const problem = nameProblem(name);
  if (problem) return problem;
  const share =
    input.errorsShare === undefined
      ? undefined
      : cleanAppShare(input.errorsShare);
  if (typeof share === "object") return share.error;
  const repo =
    input.repository === undefined
      ? undefined
      : cleanRepository(input.repository ?? "");
  if (repo && "error" in repo) return repo.error;
  const slug = input.slug?.trim().toLowerCase() || a.slug;
  const badSlug = slug === a.slug ? null : slugProblem(db, a, slug);
  if (badSlug) return badSlug;
  if (input.platform && !platformOf(input.platform))
    return `Pick a platform from the list: ${PLATFORMS.map((p) => p.id).join(", ")}.`;
  if (input.pageId) {
    const page = db
      .select({ id: statusPage.id, projectId: statusPage.projectId })
      .from(statusPage)
      .where(
        and(
          eq(statusPage.id, input.pageId),
          eq(statusPage.userId, a.teamId),
          visiblePage,
        ),
      )
      .get();
    if (!page) return "Pick one of the team's status pages.";
    // An app shows on a page of its own project; to show on another
    // project's page it is moved there first.
    if (a.projectId && page.projectId && page.projectId !== a.projectId)
      return "That status page is in another project.";
  }
  db.update(app)
    .set({
      name,
      slug,
      platform: input.platform,
      pageId: input.pageId,
      // Left out, the column is left alone, whatever `a` was read as.
      ...(share === undefined ? {} : { errorsShare: share }),
      ...(repo === undefined ? {} : { repository: repo.repository }),
    })
    .where(eq(app.id, a.id))
    .run();
  return null;
}

/** Sets the share of the team's monthly errors the app may use, in percent. */
export function setErrorsShare(db: Db, a: App, percent: number): string | null {
  const share = cleanAppShare(percent);
  if (typeof share === "object") return share.error;
  db.update(app).set({ errorsShare: share }).where(eq(app.id, a.id)).run();
  return null;
}

/**
 * Removes an app, its keys and its stars. Its events go with step 10's
 * store. Says why its project stays, when only its on-call's sources or alerts keep
 * it (dropIfEmpty); null otherwise.
 */
export function deleteApp(db: Db, a: App): string | null {
  return db.transaction((tx) => {
    tx.delete(app).where(eq(app.id, a.id)).run();
    // The last thing out of a project takes the project with it.
    return dropIfEmpty(tx, a.projectId);
  });
}

export function appKeys(db: Db, appId: string): AppKey[] {
  return db
    .select()
    .from(appKey)
    .where(eq(appKey.appId, appId))
    .orderBy(asc(appKey.createdAt))
    .all();
}

/** The key the snippet shows: the oldest one not revoked. */
export function liveKey(db: Db, appId: string): AppKey | undefined {
  return db
    .select()
    .from(appKey)
    .where(and(eq(appKey.appId, appId), isNull(appKey.revokedAt)))
    .orderBy(asc(appKey.createdAt))
    .get();
}

/** What protects a key: the websites it may be used from and its events a minute. */
export interface KeyProtection {
  /** A list, or text with one host name per line or comma; empty for any website. */
  allowedWebsites?: string | readonly string[];
  ratePerMinute?: number;
}

/** The protection as given, checked, or why it will not do; what is left out stays as `from`. */
function cleanProtection(
  input: KeyProtection,
  from: { allowedOrigins: string[]; ratePerMinute: number },
): { allowedOrigins: string[]; ratePerMinute: number } | { error: string } {
  let allowedOrigins = from.allowedOrigins;
  if (input.allowedWebsites !== undefined) {
    const list = cleanWebsites(input.allowedWebsites);
    if ("error" in list) return list;
    allowedOrigins = list;
  }
  let ratePerMinute = from.ratePerMinute;
  if (input.ratePerMinute !== undefined) {
    const rate = cleanKeyRate(input.ratePerMinute);
    if (typeof rate === "object") return rate;
    ratePerMinute = rate;
  }
  return { allowedOrigins, ratePerMinute };
}

export function addKey(
  db: Db,
  a: App,
  label: string,
  now: number,
  protection: KeyProtection = {},
): AppKey | { error: string } {
  const name = label.trim() || "Key";
  if (name.length > 60) return { error: "Keep the label to 60 characters." };
  if (appKeys(db, a.id).filter((k) => !k.revokedAt).length >= MAX_KEYS)
    return { error: `Keep at most ${MAX_KEYS} keys.` };
  const clean = cleanProtection(protection, {
    allowedOrigins: [],
    ratePerMinute: KEY_RATE_DEFAULT,
  });
  if ("error" in clean) return clean;
  const key = newKey();
  db.insert(appKey)
    .values({ key, appId: a.id, label: name, createdAt: now, ...clean })
    .run();
  return appKeys(db, a.id).find((k) => k.key === key)!;
}

/**
 * Sets a live key's allowed websites and events a minute; what is left
 * out stays. The caller asks for the keys to be pushed. A revoked key is
 * refused by intake already, so it keeps what it had.
 */
export function setKeyProtection(
  db: Db,
  a: App,
  key: string,
  input: KeyProtection,
): AppKey | { error: string } {
  const k = appKeys(db, a.id).find((x) => x.key === key.trim().toLowerCase());
  if (!k) return { error: "That key is gone." };
  if (k.revokedAt !== null) return { error: "That key is revoked." };
  const clean = cleanProtection(input, k);
  if ("error" in clean) return clean;
  db.update(appKey).set(clean).where(eq(appKey.key, k.key)).run();
  return appKeys(db, a.id).find((x) => x.key === k.key)!;
}

/** Refuses to revoke the last live key: an app always has a DSN. */
export function revokeKey(
  db: Db,
  a: App,
  key: string,
  now: number,
): string | null {
  const live = appKeys(db, a.id).filter((k) => !k.revokedAt);
  if (!live.some((k) => k.key === key)) return "That key is gone.";
  if (live.length === 1) return "Add another key before revoking the last.";
  db.update(appKey)
    .set({ revokedAt: now })
    .where(and(eq(appKey.key, key), eq(appKey.appId, a.id)))
    .run();
  return null;
}

/** Which of these apps the person starred. */
export function starredApps(
  db: Db,
  userId: string,
  appIds: string[],
): Set<string> {
  if (appIds.length === 0) return new Set();
  return new Set(
    db
      .select({ id: appStar.appId })
      .from(appStar)
      .where(and(eq(appStar.userId, userId), inArray(appStar.appId, appIds)))
      .all()
      .map((r) => r.id),
  );
}

export function setStar(
  db: Db,
  userId: string,
  appId: string,
  on: boolean,
): void {
  if (on)
    db.insert(appStar).values({ userId, appId }).onConflictDoNothing().run();
  else
    db.delete(appStar)
      .where(and(eq(appStar.userId, userId), eq(appStar.appId, appId)))
      .run();
}

/** The environments some apps' events named, by name, once each. */
export function environmentsOf(db: Db, appIds: string[]): string[] {
  if (appIds.length === 0) return [];
  return [
    ...new Set(
      db
        .select({ name: appEnvironment.name })
        .from(appEnvironment)
        .where(inArray(appEnvironment.appId, appIds))
        .orderBy(asc(appEnvironment.name))
        .all()
        .map((r) => r.name),
    ),
  ];
}
