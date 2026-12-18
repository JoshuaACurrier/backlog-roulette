import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "./db.js";
import type { StoreItem } from "./steam/api.js";

/**
 * On-disk cache of Steam artwork. An image is fetched from Steam's CDN the first time it
 * is asked for, kept under the cache folder, and served from disk after that. Total size
 * is capped: past the cap, the least recently viewed images go first. Images Steam doesn't
 * have are remembered for a week so they aren't asked for on every page view.
 *
 * Images aren't part of the database backups: they can always be fetched again.
 */

/**
 * "shot" is a screenshot's thumbnail; "shotfull" the full size, fetched when someone opens it.
 * "ach" and "achgray" are achievement icons (unlocked and locked), indexed by their place in
 * the stored achievement list.
 */
export type ImageKind = "capsule" | "header" | "hero" | "shot" | "shotfull" | "ach" | "achgray";
export const IMAGE_KINDS: ImageKind[] = ["capsule", "header", "hero", "shot", "shotfull", "ach", "achgray"];
type ScreenshotKind = "shot" | "shotfull";
type AchievementKind = "ach" | "achgray";
export const isScreenshotKind = (k: ImageKind): k is ScreenshotKind => k === "shot" || k === "shotfull";
const isAchievementKind = (k: ImageKind): k is AchievementKind => k === "ach" || k === "achgray";
/** Kinds with an index in their URL, and its upper bound. */
export const maxImageIndex = (k: ImageKind): number | null => (isScreenshotKind(k) ? 50 : isAchievementKind(k) ? 9999 : null);

const CDN = "https://shared.akamai.steamstatic.com/store_item_assets/";
/** Only these hosts are fetched from; image URLs come from Steam data, never from a request. */
const ALLOWED_HOSTS = /(^|\.)steamstatic\.com$|(^|\.)akamaihd\.net$/;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MISS_RETRY_AFTER = 7 * 24 * 60 * 60;
/** last_access is rewritten at most this often per image, not on every view. */
const TOUCH_EVERY = 60 * 60;

const now = () => Math.floor(Date.now() / 1000);
const shortHash = (s: string) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 10);

/** Asset file names by kind, best first. The game page's banner falls back to the header. */
const ASSET_KEYS: Record<Exclude<ImageKind, ScreenshotKind | AchievementKind>, { asset: string; plain: string }[]> = {
  capsule: [{ asset: "library_capsule", plain: "library_600x900.jpg" }],
  header: [{ asset: "header", plain: "header.jpg" }],
  hero: [
    { asset: "library_hero", plain: "library_hero.jpg" },
    { asset: "header", plain: "header.jpg" },
  ],
};

interface AppImageData {
  items_json: string | null;
  store_json: string | null;
  /** The stored achievement list (achievements.data_json), for icons. */
  ach_json?: string | null;
}

/**
 * The CDN URLs to try for one image, best first. Newer apps keep artwork under hashed
 * paths given in GetItems `assets`; apps without store data get the plain legacy paths.
 */
/**
 * An achievement icon's URLs, best first. The schema gives the old community-images path;
 * newer apps keep their icons only under shared.fastly's community_assets, so that path is
 * tried next. (A new candidate list changes the cache version, so stored misses are retried.)
 */
export function achievementIconCandidates(url: string | null | undefined): string[] {
  if (!url) return [];
  const m = /\/steamcommunity\/public\/images\/apps\/(\d+)\/([^/?#]+)$/.exec(url);
  return m ? [url, `https://shared.fastly.steamstatic.com/community_assets/images/apps/${m[1]}/${m[2]}`] : [url];
}

export function imageCandidates(appid: number, kind: ImageKind, data: AppImageData | undefined, index = 0): string[] {
  if (isScreenshotKind(kind)) {
    const shots = data?.store_json
      ? (JSON.parse(data.store_json).screenshots as { path_thumbnail?: string; path_full?: string }[] | undefined)
      : undefined;
    const url = kind === "shot" ? shots?.[index]?.path_thumbnail : shots?.[index]?.path_full;
    return url ? [url] : [];
  }
  if (isAchievementKind(kind)) {
    const item = data?.ach_json ? (JSON.parse(data.ach_json) as { items: { icon: string | null; iconGray: string | null }[] }).items[index] : undefined;
    return achievementIconCandidates(kind === "ach" ? item?.icon : item?.iconGray);
  }
  const assets = data?.items_json ? (JSON.parse(data.items_json) as StoreItem).assets : undefined;
  return assetCandidates(appid, kind, assets);
}

type Assets = StoreItem["assets"];

function assetCandidates(appid: number, kind: Exclude<ImageKind, ScreenshotKind | AchievementKind>, assets: Assets): string[] {
  const format = typeof assets?.asset_url_format === "string" ? assets.asset_url_format : null;
  const urls: string[] = [];
  for (const { asset, plain } of ASSET_KEYS[kind]) {
    const file = assets?.[asset];
    if (format && typeof file === "string") urls.push(CDN + format.replace("${FILENAME}", file));
    else if (!assets) urls.push(`${CDN}steam/apps/${appid}/${plain}`);
  }
  return [...new Set(urls)];
}

/** A version for an image URL: changes when Steam's artwork does, so it can be cached forever. */
export function imageVersion(candidates: string[]): string | null {
  return candidates.length ? shortHash(candidates.join("|")) : null;
}

/** Versions of a game's capsule, header and hero, parsing its store data once. */
export function imageVersions(appid: number, itemsJson: string | null): { capsule: string | null; header: string | null; hero: string | null } {
  const assets = itemsJson ? (JSON.parse(itemsJson) as StoreItem).assets : undefined;
  return {
    capsule: imageVersion(assetCandidates(appid, "capsule", assets)),
    header: imageVersion(assetCandidates(appid, "header", assets)),
    hero: imageVersion(assetCandidates(appid, "hero", assets)),
  };
}

export interface CachedImage {
  file: string;
  contentType: string;
  version: string;
}

interface Row {
  key: string;
  source: string;
  file: string | null;
  content_type: string | null;
  bytes: number;
  status: number;
  fetched_at: number;
  last_access: number;
}

export class ImageFetchError extends Error {}

export class ImageCache {
  private readonly inFlight = new Map<string, Promise<CachedImage | null>>();

  constructor(
    private readonly db: Db,
    readonly dir: string,
    readonly maxBytes: number,
  ) {}

  totalBytes(): number {
    return (this.db.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM image_cache").get() as { n: number }).n;
  }

  stats(): { images: number; bytes: number; maxBytes: number } {
    const images = (this.db.prepare("SELECT COUNT(*) AS n FROM image_cache WHERE status = 200").get() as { n: number }).n;
    return { images, bytes: this.totalBytes(), maxBytes: this.maxBytes };
  }

  has(appid: number, kind: ImageKind, index = 0): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM image_cache WHERE key = ?").get(cacheKey(appid, kind, index)));
  }

  private appData(appid: number, kind: ImageKind): AppImageData | undefined {
    if (isAchievementKind(kind)) {
      const row = this.db.prepare("SELECT data_json FROM achievements WHERE appid = ? ORDER BY fetched_at DESC LIMIT 1").get(appid) as
        | { data_json: string }
        | undefined;
      return { items_json: null, store_json: null, ach_json: row?.data_json ?? null };
    }
    return this.db.prepare("SELECT items_json, store_json FROM apps WHERE appid = ?").get(appid) as AppImageData | undefined;
  }

  /** The image, from disk or fetched now; null when Steam has none. */
  async get(appid: number, kind: ImageKind, index = 0, signal?: AbortSignal): Promise<CachedImage | null> {
    const candidates = imageCandidates(appid, kind, this.appData(appid, kind), index);
    const version = imageVersion(candidates);
    if (!version) return null;
    const key = cacheKey(appid, kind, index);
    const row = this.db.prepare("SELECT * FROM image_cache WHERE key = ?").get(key) as Row | undefined;
    const t = now();

    if (row && row.source === version) {
      if (row.status === 200 && row.file && fs.existsSync(path.join(this.dir, row.file))) {
        if (t - row.last_access > TOUCH_EVERY) this.db.prepare("UPDATE image_cache SET last_access = ? WHERE key = ?").run(t, key);
        return { file: path.join(this.dir, row.file), contentType: row.content_type ?? "image/jpeg", version };
      }
      if (row.status === 404 && t - row.fetched_at < MISS_RETRY_AFTER) return null;
    }

    // One fetch per image, however many requests ask for it at once.
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = this.fetchAndStore(appid, kind, index, key, candidates, version, row, signal).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, pending);
    }
    return pending;
  }

  private async fetchAndStore(
    appid: number,
    kind: ImageKind,
    index: number,
    key: string,
    candidates: string[],
    version: string,
    old: Row | undefined,
    signal?: AbortSignal,
  ): Promise<CachedImage | null> {
    for (const url of candidates) {
      if (!ALLOWED_HOSTS.test(new URL(url).hostname)) continue;
      let res: Response;
      try {
        const timeout = AbortSignal.timeout(15_000);
        res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      } catch {
        if (signal?.aborted) throw signal.reason;
        throw new ImageFetchError("Steam CDN unreachable");
      }
      if (res.status === 404 || res.status === 403) continue;
      if (!res.ok) throw new ImageFetchError(`Steam CDN answered HTTP ${res.status}`);
      const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim();
      if (!contentType.startsWith("image/")) continue;
      if (Number(res.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES) continue;
      const body = Buffer.from(await res.arrayBuffer());
      if (body.length > MAX_IMAGE_BYTES || body.length === 0) continue;

      const ext = contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : "jpg";
      const rel = path.join(String(appid), `${kind}${maxImageIndex(kind) !== null ? `-${index}` : ""}-${version}.${ext}`);
      const abs = path.join(this.dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const tmp = `${abs}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, abs);
      if (old?.file && old.file !== rel) fs.rmSync(path.join(this.dir, old.file), { force: true });
      this.upsert(key, appid, version, rel, contentType, body.length, 200);
      this.evict();
      return { file: abs, contentType, version };
    }
    if (old?.file) fs.rmSync(path.join(this.dir, old.file), { force: true });
    this.upsert(key, appid, version, null, null, 0, 404);
    return null;
  }

  private upsert(key: string, appid: number, source: string, file: string | null, contentType: string | null, bytes: number, status: number) {
    const t = now();
    this.db
      .prepare(
        `INSERT INTO image_cache (key, appid, source, file, content_type, bytes, status, fetched_at, last_access)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET source = excluded.source, file = excluded.file, content_type = excluded.content_type,
           bytes = excluded.bytes, status = excluded.status, fetched_at = excluded.fetched_at, last_access = excluded.last_access`,
      )
      .run(key, appid, source, file, contentType, bytes, status, t, t);
  }

  /** Past the cap, removes the least recently viewed images down to 90% of it. */
  evict(): number {
    let total = this.totalBytes();
    if (total <= this.maxBytes) return 0;
    const target = Math.floor(this.maxBytes * 0.9);
    const rows = this.db.prepare("SELECT key, file, bytes FROM image_cache WHERE status = 200 ORDER BY last_access, key").all() as {
      key: string;
      file: string;
      bytes: number;
    }[];
    const del = this.db.prepare("DELETE FROM image_cache WHERE key = ?");
    let removed = 0;
    for (const r of rows) {
      if (total <= target) break;
      fs.rmSync(path.join(this.dir, r.file), { force: true });
      del.run(r.key);
      total -= r.bytes;
      removed++;
    }
    return removed;
  }
}

export function cacheKey(appid: number, kind: ImageKind, index = 0): string {
  return maxImageIndex(kind) !== null ? `${appid}:${kind}:${index}` : `${appid}:${kind}`;
}

/**
 * Background fill of the grid artwork for every playable owned game, so scrolling the
 * library never waits on Steam. Stops at 80% of the cache cap, leaving room for the
 * game-page images people actually open.
 */
export async function prefillCapsules(
  cache: ImageCache,
  db: Db,
  steamId: string,
  opts: { signal?: AbortSignal; delayMs?: number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
): Promise<{ fetched: number; missing: number; stoppedAtCap: boolean }> {
  const appids = (
    db
      .prepare(
        `SELECT o.appid FROM owned_games o JOIN apps a ON a.appid = o.appid
         WHERE o.steamid = ? AND (a.type IN ('game', 'mod') OR a.type IS NULL)
         ORDER BY o.playtime_minutes = 0 DESC, a.name COLLATE NOCASE`,
      )
      .all(steamId) as { appid: number }[]
  ).map((r) => r.appid);
  let fetched = 0;
  let missing = 0;
  let failures = 0;
  for (const appid of appids) {
    opts.signal?.throwIfAborted();
    if (cache.totalBytes() > cache.maxBytes * 0.8) return { fetched, missing, stoppedAtCap: true };
    if (cache.has(appid, "capsule")) continue;
    try {
      const img = await cache.get(appid, "capsule", 0, opts.signal);
      if (img) fetched++;
      else missing++;
      failures = 0;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (++failures >= 20) throw new Error(`image prefill: 20 failures in a row (${(err as Error).message})`);
    }
    if (opts.sleep && opts.delayMs) await opts.sleep(opts.delayMs, opts.signal);
  }
  return { fetched, missing, stoppedAtCap: false };
}
