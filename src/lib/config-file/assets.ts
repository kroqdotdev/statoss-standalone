import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, extname, isAbsolute, resolve, sep } from "node:path";
import type { Db } from "@/db";
import {
  ASSET_TYPES,
  assetProblem,
  deleteAsset,
  setAsset,
  type AssetKind,
} from "../page-assets";
import { fetchPublic } from "../public-fetch";
import type { Apply, AppliedPage } from "./apply";
import { marksOf, saveMark } from "./marks";
import type { FilePage } from "./schema";

/**
 * A page's logo and favicon, from a file next to config.yaml or an address.
 * Either way the image is kept in the database, where the dashboard's
 * uploads are, so the page needs nothing else to draw it.
 */

const KINDS: AssetKind[] = ["logo", "favicon"];
const REDIRECTS = 3;

/** What was read last, by kind: the name in the file and the image's hash. */
type Applied = Partial<Record<AssetKind, { from: string; hash: string }>>;

function isRemote(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/** A picture's file, or null when it is an address or outside the folder. */
function assetPath(value: string, configPath: string): string | null {
  if (isRemote(value)) return null;
  if (isAbsolute(value)) return value;
  const dir = dirname(resolve(configPath));
  const path = resolve(dir, value);
  return path.startsWith(dir.endsWith(sep) ? dir : dir + sep) ? path : null;
}

/** The picture files a page names, to watch for changes. */
export function assetPaths(entry: FilePage, configPath: string): string[] {
  return KINDS.flatMap((kind) => {
    const value = entry[kind];
    const path = value ? assetPath(value, configPath) : null;
    return path ? [path] : [];
  });
}

function typeOf(name: string): string {
  const ext = extname(name).slice(1).toLowerCase().replace("jpeg", "jpg");
  return Object.keys(ASSET_TYPES).find((t) => ASSET_TYPES[t] === ext) ?? "";
}

export function applyAssets(
  ctx: Apply,
  { entry, page }: AppliedPage,
  configPath: string,
): void {
  const applied = appliedTo(ctx.db, page.id);
  for (const kind of KINDS) {
    const value = entry[kind];
    const held = applied[kind];
    if (value === undefined) {
      if (held) {
        deleteAsset(page.id, kind, ctx.db);
        note(ctx.db, page.id, kind, null, ctx.now);
      }
      continue;
    }
    const where = `page "${entry.name}": ${kind} ${value}`;
    if (isRemote(value)) {
      if (held?.from !== value)
        ctx.later(() => fetchAsset(ctx, page.id, kind, value, where));
      continue;
    }
    const path = assetPath(value, configPath);
    if (path === null) {
      ctx.warn(`${where} is outside the folder config.yaml is in`);
      continue;
    }
    let data: Buffer;
    try {
      data = readFileSync(/* turbopackIgnore: true */ path);
    } catch {
      ctx.warn(`${where} could not be read`);
      continue;
    }
    store(ctx, page.id, kind, value, typeOf(value), data, where);
  }
}

function store(
  ctx: Apply,
  pageId: string,
  kind: AssetKind,
  from: string,
  type: string,
  data: Buffer,
  where: string,
): void {
  const problem = assetProblem(type, data.length);
  if (problem !== null) return ctx.warn(`${where} is not used. ${problem}`);
  const hash = createHash("sha256").update(data).digest("base64url");
  if (appliedTo(ctx.db, pageId)[kind]?.hash === hash) return;
  setAsset(pageId, kind, type, data, ctx.now, ctx.db);
  note(ctx.db, pageId, kind, { from, hash }, ctx.now);
}

async function fetchAsset(
  ctx: Apply,
  pageId: string,
  kind: AssetKind,
  from: string,
  where: string,
): Promise<void> {
  try {
    let url = from;
    for (let hop = 0; ; hop++) {
      const res = await fetchPublic(url, {
        signal: AbortSignal.timeout(10_000),
      });
      const next = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && next && hop < REDIRECTS) {
        await res.body?.cancel();
        url = new URL(next, url).href;
        continue;
      }
      if (!res.ok) throw new Error(`the answer was ${res.status}`);
      const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
      const data = Buffer.from(await res.arrayBuffer());
      store(ctx, pageId, kind, from, type, data, where);
      return;
    }
  } catch (err) {
    ctx.warn(
      `${where} could not be fetched: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function markOf(db: Db, pageId: string) {
  return [...marksOf(db, "page").values()].find((m) => m.itemId === pageId);
}

function appliedTo(db: Db, pageId: string): Applied {
  return (markOf(db, pageId)?.detail.assets ?? {}) as Applied;
}

function note(
  db: Db,
  pageId: string,
  kind: AssetKind,
  value: { from: string; hash: string } | null,
  now: number,
): void {
  const mark = markOf(db, pageId);
  if (!mark) return;
  const assets = { ...((mark.detail.assets ?? {}) as Applied) };
  if (value) assets[kind] = value;
  else delete assets[kind];
  const detail = { ...mark.detail, assets };
  saveMark(db, "page", mark.key, pageId, detail, now, mark.goneAt);
}
