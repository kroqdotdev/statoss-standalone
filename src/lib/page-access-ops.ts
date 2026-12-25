import { asc, count, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { pageViewer, statusPage, type StatusPage } from "@/db/schema";
import { EMAIL_HINT, EMAIL_SHAPE } from "./email-shape";
import { newId } from "./ids";
import { mayMail } from "./mail-guard";
import { hashPassword } from "./page-access";
import type { Fail } from "./page-ops";
import {
  forgetViewerTokens,
  MAX_VIEWERS,
  newViewerSecret,
  normalEmail,
  parseDomains,
  parseNetworks,
} from "./page-viewers";
import { pageUrl } from "./pages";
import { sendViewerInvite } from "./viewer-mail";

/**
 * Who can open a page: anyone, a shared password, or the people and email
 * domains a private page allows. The dashboard's Access screen and the
 * API's access routes both go through these; the
 * caller audits and refreshes. A stored password or its hash is never part
 * of what comes back.
 */

/** A refusal, in words for whoever asked. */
export type AccessFail = Pick<Fail, "error" | "code">;

const fail = (error: string, code: AccessFail["code"] = "bad_request") => ({
  error,
  code,
});

export interface AccessInput {
  /** Whether the page is private once this is saved. */
  on: boolean;
  /** Email domains, one per line, when the request names them. Only a private page takes them. */
  domains?: string;
  /** Networks, one per line, when the request names them. */
  networks?: string;
  /** A shared password to set; empty leaves it as it is. A private page has none. */
  password: string;
}

/**
 * Private on or off, and with it the email domains and the
 * networks it allows; or, for a public page, a shared password. Everything
 * is checked before anything is saved. Turning private on takes the
 * password away and gives the page a new secret, so no cookie or key from an
 * earlier spell comes back.
 */
export function saveAccess(
  db: Db,
  page: StatusPage,
  input: AccessInput,
):
  | AccessFail
  | { unchanged: true }
  | { said: string[]; flipped: boolean; passwordSet: boolean } {
  const on = input.on;
  const changes: Partial<typeof statusPage.$inferInsert> = {};
  const said: string[] = [];
  if (on !== page.isPrivate) {
    Object.assign(
      changes,
      on
        ? {
            isPrivate: true,
            passwordHash: null,
            viewerSecret: newViewerSecret(),
          }
        : { isPrivate: false },
    );
    said.push(on ? "made private" : "made public");
  }
  if (on && input.domains !== undefined) {
    const parsed = parseDomains(input.domains);
    if ("error" in parsed) return fail(parsed.error);
    if (parsed.domains.join("\n") !== page.viewerDomains.join("\n")) {
      changes.viewerDomains = parsed.domains;
      said.push(
        parsed.domains.length > 0
          ? `viewer domains ${parsed.domains.join(", ")}`
          : "no viewer domains",
      );
    }
  }
  if (on && input.networks !== undefined) {
    const parsed = parseNetworks(input.networks);
    if ("error" in parsed) return fail(parsed.error);
    if (parsed.networks.join("\n") !== page.viewerNetworks.join("\n")) {
      changes.viewerNetworks = parsed.networks;
      said.push(
        parsed.networks.length > 0
          ? `viewer networks ${parsed.networks.join(", ")}`
          : "no viewer networks",
      );
    }
  }
  const password = on ? "" : input.password;
  if (password !== "") {
    if (password.length < 6) return fail("Use at least 6 characters.");
    if (password.length > 200) return fail("That is too long.");
    // A password page is not a private one.
    changes.passwordHash = hashPassword(password);
    changes.isPrivate = false;
    said.push("password set");
  }
  if (said.length === 0) return { unchanged: true };
  db.update(statusPage).set(changes).where(eq(statusPage.id, page.id)).run();
  if (on !== page.isPrivate) forgetViewerTokens(db, page.id);
  return { said, flipped: on !== page.isPrivate, passwordSet: password !== "" };
}

/** Takes the shared password away: the page is open again. */
export function removePagePassword(db: Db, pageId: string): void {
  db.update(statusPage)
    .set({ passwordHash: null })
    .where(eq(statusPage.id, pageId))
    .run();
}

/** A new viewer secret: every viewer signs in again, and the key changes. */
export function signOutPageViewers(db: Db, pageId: string): void {
  db.update(statusPage)
    .set({ viewerSecret: newViewerSecret() })
    .where(eq(statusPage.id, pageId))
    .run();
  forgetViewerTokens(db, pageId);
}

/**
 * Adds someone to the list of people who may open a private page, and,
 * when the page is private, tells them where it is. Someone already on the
 * list is not added again.
 */
export async function addPageViewer(
  db: Db,
  teamId: string,
  page: StatusPage,
  input: string,
): Promise<AccessFail | { added: boolean; email: string }> {
  const email = normalEmail(input);
  if (!EMAIL_SHAPE.test(email) || email.length > 254) return fail(EMAIL_HINT);
  const listed = db
    .select({ n: count() })
    .from(pageViewer)
    .where(eq(pageViewer.pageId, page.id))
    .get();
  if ((listed?.n ?? 0) >= MAX_VIEWERS)
    return fail(`A page lists at most ${MAX_VIEWERS} people.`, "limit_reached");
  const added = db
    .insert(pageViewer)
    .values({ id: newId(), pageId: page.id, email, createdAt: new Date() })
    .onConflictDoNothing()
    .run().changes;
  if (added === 0) return { added: false, email };
  if (page.isPrivate && mayMail("viewer", email, Date.now(), teamId))
    await sendViewerInvite(page, pageUrl(page), email).catch((err: unknown) =>
      console.error("[viewers] invitation failed", err),
    );
  return { added: true, email };
}

/**
 * Whether a page can take these people on its list: it stays within
 * MAX_VIEWERS. Someone already listed takes
 * no room. The API asks before it saves anything, so a refused request
 * changes nothing.
 */
export function viewerRoom(
  db: Db,
  page: StatusPage,
  emails: string[],
): AccessFail | null {
  if (emails.length === 0) return null;
  const listed = new Set(
    db
      .select({ email: pageViewer.email })
      .from(pageViewer)
      .where(eq(pageViewer.pageId, page.id))
      .all()
      .map((v) => v.email),
  );
  for (const email of emails.map(normalEmail)) listed.add(email);
  if (listed.size > MAX_VIEWERS)
    return fail(`A page lists at most ${MAX_VIEWERS} people.`, "limit_reached");
  return null;
}

/**
 * How the API says who can open a page. Nothing secret is in it. The people
 * on the list (their addresses and when they last signed in) are part of
 * it only when `withViewers` is set: a key that can only read does not get
 * them.
 */
export function accessView(db: Db, page: StatusPage, withViewers: boolean) {
  const viewers = withViewers
    ? db
        .select()
        .from(pageViewer)
        .where(eq(pageViewer.pageId, page.id))
        .orderBy(asc(pageViewer.email))
        .all()
    : [];
  return {
    pageId: page.id,
    mode: page.isPrivate
      ? ("private" as const)
      : page.passwordHash !== null
        ? ("password" as const)
        : ("public" as const),
    private: page.isPrivate,
    passwordProtected: page.passwordHash !== null,
    viewerDomains: page.viewerDomains,
    viewerNetworks: page.viewerNetworks,
    ...(withViewers
      ? {
          viewers: viewers.map((v) => ({
            email: v.email,
            addedAt: v.createdAt.toISOString(),
            lastSignedInAt: v.lastSignedInAt?.toISOString() ?? null,
          })),
        }
      : {}),
    allowed: {
      private: true,
      password: true,
      networks: true,
    },
  };
}
