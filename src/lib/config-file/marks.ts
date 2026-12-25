import { and, eq, isNull, ne } from "drizzle-orm";
import type { Db } from "@/db";
import {
  provisioned,
  type Provisioned,
  type ProvisionedKind,
} from "@/db/schema";

/**
 * Which rows the files made (table provisioned): what lets the next apply
 * find them again, and the dashboard say that config.yaml decides them.
 */

type Reader = Pick<Db, "select">;
type Writer = Pick<Db, "select" | "insert" | "update" | "delete">;

/** Every mark of a kind, by key, those put away included. */
export function marksOf(
  db: Reader,
  kind: ProvisionedKind,
): Map<string, Provisioned> {
  return new Map(
    db
      .select()
      .from(provisioned)
      .where(eq(provisioned.kind, kind))
      .all()
      .map((m) => [m.key, m]),
  );
}

export function saveMark(
  db: Writer,
  kind: ProvisionedKind,
  key: string,
  itemId: string,
  detail: Record<string, unknown>,
  now: number,
  goneAt: number | null = null,
): void {
  const row = { itemId, detail, goneAt, updatedAt: now };
  db.insert(provisioned)
    .values({ kind, key, ...row })
    .onConflictDoUpdate({
      target: [provisioned.kind, provisioned.key],
      set: row,
    })
    .run();
}

export function dropMark(db: Writer, kind: ProvisionedKind, key: string): void {
  db.delete(provisioned)
    .where(and(eq(provisioned.kind, kind), eq(provisioned.key, key)))
    .run();
}

/**
 * The ids of the pages, monitors, destinations, incidents or templates the
 * files decide now. The dashboard marks these: an edit there lasts until
 * the file is applied again. One that has left the file is the
 * dashboard's to keep or remove.
 */
export function provisionedIds(db: Reader, kind: ProvisionedKind): Set<string> {
  return new Set(
    db
      .select({ id: provisioned.itemId })
      .from(provisioned)
      .where(and(eq(provisioned.kind, kind), isNull(provisioned.goneAt)))
      .all()
      .map((r) => r.id),
  );
}

export function isProvisioned(
  db: Reader,
  kind: ProvisionedKind,
  id: string,
): boolean {
  return (
    db
      .select({ key: provisioned.key })
      .from(provisioned)
      .where(
        and(
          eq(provisioned.itemId, id),
          eq(provisioned.kind, kind),
          isNull(provisioned.goneAt),
        ),
      )
      .get() !== undefined
  );
}

/** Not the owner's account: what an import makes belongs to it too. */
const MADE = ne(provisioned.kind, "account");

/** Sets the marks aside for an import, which must not take their rows for its own. */
export function takeMarks(db: Writer): Provisioned[] {
  const held = db.select().from(provisioned).where(MADE).all();
  db.delete(provisioned).where(MADE).run();
  return held;
}

/** Puts them back over the import's, whose rows are then the dashboard's. */
export function putMarks(db: Writer, held: Provisioned[]): void {
  db.delete(provisioned).where(MADE).run();
  for (const mark of held) db.insert(provisioned).values(mark).run();
}
