import { randomBytes } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import { subscriber } from "@/db/schema";
import { newId } from "./ids";
import { IMPORT_MAX, readAddresses } from "./read-addresses";
import { viewerMatcher } from "./page-viewers";
import { confirmedSubscriberCount } from "./subscribers";

export { IMPORT_MAX, readAddresses };

/*
 * Moving a page's subscribers in from another tool, and out again. The
 * import takes what Statuspage, Instatus, Better Stack and the rest hand
 * out: a CSV with an email column, or addresses one per line. The owner
 * says the people asked for the page's updates, so they are added
 * confirmed and nobody is mailed. It fills the page's allowance and no
 * more: nothing it adds is billed as overage.
 */

export interface ImportPlan {
  /** New addresses that fit. */
  add: string[];
  /** Addresses waiting for their link, which the import confirms. */
  confirm: string[];
  /** Already confirmed on the page. */
  already: number;
  invalid: number;
  /** On a private page, addresses that may not see it. */
  notAllowed: number;
  /** Past the allowance, blocks included. */
  noRoom: number;
  /** Past IMPORT_MAX, not read. */
  cut: number;
}

/** What an import would do, before it does it. */
export function planImport(
  db: Db,
  page: {
    id: string;
    userId: string;
    isPrivate: boolean;
    viewerDomains: string[];
  },
  text: string,
  cap: number,
  /** What the browser left out when it read the paste first. */
  before: { invalid: number; cut: number } = { invalid: 0, cut: 0 },
): ImportPlan {
  const read = readAddresses(text);
  const addresses = read.addresses.slice(0, IMPORT_MAX);
  const existing = new Map<string, number | null>();
  for (let i = 0; i < addresses.length; i += 500)
    for (const row of db
      .select({ email: subscriber.email, confirmedAt: subscriber.confirmedAt })
      .from(subscriber)
      .where(
        and(
          eq(subscriber.pageId, page.id),
          eq(subscriber.kind, "email"),
          inArray(subscriber.email, addresses.slice(i, i + 500)),
        ),
      )
      .all())
      existing.set(row.email, row.confirmedAt);
  let room = Math.max(0, cap - confirmedSubscriberCount(db, page.id));
  const plan: ImportPlan = {
    add: [],
    confirm: [],
    already: 0,
    invalid: read.invalid + before.invalid,
    notAllowed: 0,
    noRoom: 0,
    cut: read.addresses.length - addresses.length + before.cut,
  };
  const mayView = page.isPrivate ? viewerMatcher(db, page) : () => true;
  for (const address of addresses) {
    const confirmedAt = existing.get(address);
    if (confirmedAt != null) {
      plan.already++;
      continue;
    }
    if (!mayView(address)) {
      plan.notAllowed++;
      continue;
    }
    if (room === 0) {
      plan.noRoom++;
      continue;
    }
    room--;
    if (existing.has(address)) plan.confirm.push(address);
    else plan.add.push(address);
  }
  return plan;
}

/** Writes a plan: new addresses in, waiting ones confirmed. Returns how many. */
export function applyImport(
  db: Db,
  pageId: string,
  plan: Pick<ImportPlan, "add" | "confirm">,
  now: number,
): number {
  db.transaction((tx) => {
    for (const email of plan.add)
      tx.insert(subscriber)
        .values({
          id: newId(),
          pageId,
          email,
          token: randomBytes(24).toString("base64url"),
          confirmedAt: now,
          createdAt: new Date(now),
        })
        .onConflictDoNothing()
        .run();
    for (let i = 0; i < plan.confirm.length; i += 500)
      tx.update(subscriber)
        .set({ confirmedAt: now })
        .where(
          and(
            eq(subscriber.pageId, pageId),
            eq(subscriber.kind, "email"),
            inArray(subscriber.email, plan.confirm.slice(i, i + 500)),
          ),
        )
        .run();
  });
  return plan.add.length + plan.confirm.length;
}

function csvCell(value: string | null): string {
  if (value === null) return "";
  // A cell a spreadsheet would run as a formula is kept as text.
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * A page's subscribers as CSV: the email column the import here and other
 * tools read, then what kind each is, what it follows and when it joined.
 * A channel's address is its webhook, the channel's secret, so its name
 * stands in.
 */
export function subscribersCsv(
  rows: Array<{
    kind: string;
    email: string;
    label: string | null;
    monitorIds: string | null;
    confirmedAt: number | null;
    createdAt: Date;
  }>,
  monitorNames: Map<string, string>,
): string {
  const follows = (ids: string | null) => {
    if (!ids) return "";
    try {
      const parsed = JSON.parse(ids) as unknown;
      return Array.isArray(parsed)
        ? parsed
            .map((id) => monitorNames.get(String(id)))
            .filter((n): n is string => n !== undefined)
            .join("; ")
        : "";
    } catch {
      return "";
    }
  };
  const lines = [
    "email,kind,follows,confirmed_at,created_at",
    ...rows.map((r) =>
      [
        r.kind === "email" || r.kind === "webhook" ? r.email : (r.label ?? ""),
        r.kind,
        follows(r.monitorIds),
        r.confirmedAt === null ? null : new Date(r.confirmedAt).toISOString(),
        r.createdAt.toISOString(),
      ]
        .map(csvCell)
        .join(","),
    ),
  ];
  return lines.join("\r\n") + "\r\n";
}
