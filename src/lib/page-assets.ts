import { and, eq } from "drizzle-orm";
import { getDrizzle, type Db } from "@/db";
import { pageAsset } from "@/db/schema";

/**
 * A page's logo and favicon. They live in the database rather than on
 * disk so a backup of the data folder carries them, and they are
 * small: half a megabyte at most.
 */

export type AssetKind = "logo" | "favicon";

export const MAX_ASSET_BYTES = 512 * 1024;

/** Image types a browser draws in an img tag and as a favicon. */
export const ASSET_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
};

/**
 * Why an image cannot be a page's logo or favicon, or null when it can.
 * The dashboard's upload and the API's PUT check the same things; `type`
 * is the content type without its parameters.
 */
export function assetProblem(type: string, bytes: number): string | null {
  if (bytes === 0) return "Choose an image first.";
  if (!Object.hasOwn(ASSET_TYPES, type.toLowerCase()))
    return "Use a PNG, JPEG, WebP, GIF, SVG or ICO file.";
  if (bytes > MAX_ASSET_BYTES) return "Keep the image under 512 KB.";
  return null;
}

export interface PageAssetRow {
  contentType: string;
  data: Buffer;
  updatedAt: number;
}

export function getAsset(
  pageId: string,
  kind: AssetKind,
  db: Db = getDrizzle(),
): PageAssetRow | undefined {
  return db
    .select({
      contentType: pageAsset.contentType,
      data: pageAsset.data,
      updatedAt: pageAsset.updatedAt,
    })
    .from(pageAsset)
    .where(and(eq(pageAsset.pageId, pageId), eq(pageAsset.kind, kind)))
    .get();
}

/** Image types every common mail client shows; SVG and WebP are not among them. */
const MAIL_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif"]);

/** When the page's logo changed, if it is one a mail can show. */
export function mailLogoStamp(
  pageId: string,
  db: Db = getDrizzle(),
): number | null {
  const row = db
    .select({
      contentType: pageAsset.contentType,
      updatedAt: pageAsset.updatedAt,
    })
    .from(pageAsset)
    .where(and(eq(pageAsset.pageId, pageId), eq(pageAsset.kind, "logo")))
    .get();
  return row && MAIL_IMAGE_TYPES.has(row.contentType) ? row.updatedAt : null;
}

/** Which of a page's assets exist, with when they changed, for cache-busting URLs. */
export function assetStamps(
  pageId: string,
  db: Db = getDrizzle(),
): Partial<Record<AssetKind, number>> {
  const out: Partial<Record<AssetKind, number>> = {};
  for (const row of db
    .select({ kind: pageAsset.kind, updatedAt: pageAsset.updatedAt })
    .from(pageAsset)
    .where(eq(pageAsset.pageId, pageId))
    .all())
    out[row.kind] = row.updatedAt;
  return out;
}

export function setAsset(
  pageId: string,
  kind: AssetKind,
  contentType: string,
  data: Buffer,
  now: number,
  db: Db = getDrizzle(),
): void {
  db.insert(pageAsset)
    .values({ pageId, kind, contentType, data, updatedAt: now })
    .onConflictDoUpdate({
      target: [pageAsset.pageId, pageAsset.kind],
      set: { contentType, data, updatedAt: now },
    })
    .run();
}

export function deleteAsset(
  pageId: string,
  kind: AssetKind,
  db: Db = getDrizzle(),
): void {
  db.delete(pageAsset)
    .where(and(eq(pageAsset.pageId, pageId), eq(pageAsset.kind, kind)))
    .run();
}

/**
 * Headers that let an SVG be drawn but never run, whoever uploaded it. The
 * page links the file with ?v= its upload time, so a request carrying the
 * current stamp can be kept for a year: a new upload gets a new address.
 * Any other request is kept five minutes.
 */
export function assetHeaders(
  row: PageAssetRow,
  version: string | null = null,
): Record<string, string> {
  return {
    "content-type": row.contentType,
    "cache-control":
      version === String(row.updatedAt)
        ? "public, max-age=31536000, immutable"
        : "public, max-age=300",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  };
}
