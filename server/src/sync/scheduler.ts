import type { Config } from "../config.js";
import type { Db } from "../db.js";
import { backupDatabase } from "../backup.js";
import type { Notify } from "../notify.js";
import { syncOwnedGames } from "./owned.js";
import { recordSnapshot } from "../stats.js";
import { crawlAppDetails, crawlStoreItems, refreshTagNames, sleep, type CrawlOptions } from "./store.js";
import { prefillCapsules, type ImageCache } from "../images.js";
import type { AchievementStores } from "../achievements.js";
import { checkPrivateGames } from "../privacy.js";
import { listUsers, recordSync, type User } from "../users.js";
import { crawlIgdb } from "../igdb.js";

export type JobName = "owned" | "tags" | "store-items" | "igdb" | "achievements" | "images" | "private-games" | "store-details" | "backup";

/** Wrapped covers this year and last, so achievements are kept current for games played since 1 January last year. */
export function achievementsSince(now = new Date()): number {
  return Math.floor(new Date(now.getFullYear() - 1, 0, 1).getTime() / 1000);
}

export interface JobState {
  name: string;
  lastStartedAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  failingSince: number | null;
  info: unknown;
}

const now = () => Math.floor(Date.now() / 1000);

export function jobStates(db: Db): JobState[] {
  const rows = db.prepare("SELECT * FROM jobs ORDER BY name").all() as {
    name: string;
    last_started_at: number | null;
    last_ok_at: number | null;
    last_error: string | null;
    failing_since: number | null;
    info_json: string | null;
  }[];
  return rows.map((r) => ({
    name: r.name,
    lastStartedAt: r.last_started_at,
    lastOkAt: r.last_ok_at,
    lastError: r.last_error,
    failingSince: r.failing_since,
    info: r.info_json ? JSON.parse(r.info_json) : null,
  }));
}

/**
 * Runs named jobs and records how each went in the jobs table. A failure alerts once per
 * failure streak, and the first success after it sends one recovery message. Aborts
 * (shutdown) are passed through and not recorded as failures.
 */
export class JobRunner {
  /** The job running now, if any. */
  current: JobName | null = null;

  constructor(
    private readonly db: Db,
    private readonly notify: Notify,
    private readonly log: (level: "info" | "warn", msg: string) => void = () => {},
  ) {}

  lastOk(name: JobName): number | null {
    const row = this.db.prepare("SELECT last_ok_at FROM jobs WHERE name = ?").get(name) as { last_ok_at: number | null } | undefined;
    return row?.last_ok_at ?? null;
  }

  async run<T>(name: JobName, fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T | undefined> {
    this.db
      .prepare("INSERT INTO jobs (name, last_started_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last_started_at = excluded.last_started_at")
      .run(name, now());
    this.current = name;
    try {
      const result = await fn();
      const prev = this.db.prepare("SELECT failing_since FROM jobs WHERE name = ?").get(name) as { failing_since: number | null };
      this.db
        .prepare("UPDATE jobs SET last_ok_at = ?, last_error = NULL, failing_since = NULL, info_json = ? WHERE name = ?")
        .run(now(), result === undefined ? null : JSON.stringify(result), name);
      this.log("info", `${name} finished: ${JSON.stringify(result ?? null)}`);
      if (prev.failing_since) await this.notify(`Backlog Roulette: ${name} is working again.`);
      return result;
    } catch (err) {
      if (signal?.aborted) throw err;
      const message = err instanceof Error ? err.message : String(err);
      const prev = this.db.prepare("SELECT failing_since FROM jobs WHERE name = ?").get(name) as { failing_since: number | null };
      this.db
        .prepare("UPDATE jobs SET last_error = ?, failing_since = COALESCE(failing_since, ?) WHERE name = ?")
        .run(message, now(), name);
      this.log("warn", `${name} failed: ${message}`);
      if (!prev.failing_since) await this.notify(`Backlog Roulette: ${name} failed: ${message}`);
      return undefined;
    } finally {
      this.current = null;
    }
  }
}

/** Milliseconds from `from` until the next time the local clock reads hour:00. */
export function msUntilHour(hour: number, from = new Date()): number {
  const next = new Date(from);
  next.setHours(hour, 0, 0, 0);
  if (next <= from) next.setDate(next.getDate() + 1);
  return next.getTime() - from.getTime();
}

/** The owned-games sync runs at startup when its last success is older than this. */
const STARTUP_SYNC_AFTER = 20 * 60 * 60;

/**
 * Background work: the owned-games sync, the store crawls, and the nightly backup. One
 * run at a time; stop() aborts it (and any request in flight) for a clean shutdown.
 */
export class Scheduler {
  private readonly controller = new AbortController();
  private current: Promise<void> | null = null;
  private timer: NodeJS.Timeout | undefined;
  /** Stops the current run alone; controller stops everything. */
  private run = new AbortController();
  private backupDue = false;
  private interrupting: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly jobs: JobRunner,
    private readonly crawl: Omit<CrawlOptions, "signal"> = {},
    private readonly images?: ImageCache,
    private readonly achievements?: AchievementStores,
  ) {}

  get running(): boolean {
    return this.current !== null;
  }

  get currentJob(): string | null {
    return this.jobs.current;
  }

  /** Startup run (sync if stale, resume crawls), then nightly at SYNC_HOUR. */
  start(): void {
    const last = this.jobs.lastOk("owned");
    this.launch({ owned: !last || now() - last > STARTUP_SYNC_AFTER, backup: false });
    this.scheduleNightly();
  }

  /** Starts a full sync unless one is running. Returns whether it started. */
  trigger(): boolean {
    if (this.current) return false;
    this.launch({ owned: true, backup: false });
    return true;
  }

  /**
   * Stops the current run, does `change` with nothing else writing, then starts a full sync.
   * For adding and removing people: the store crawls can take hours, and pick up where they
   * left off, so a new friend's games needn't wait for them.
   */
  interrupt<T>(change: () => T): Promise<T> {
    const turn = this.interrupting.then(async () => {
      this.run.abort(new Error("restarting"));
      await this.current;
      try {
        return change();
      } finally {
        if (!this.controller.signal.aborted) this.launch({ owned: true, backup: this.backupDue });
      }
    });
    this.interrupting = turn.catch(() => {});
    return turn;
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.controller.abort(new Error("shutting down"));
    await this.current;
  }

  private scheduleNightly(): void {
    if (this.controller.signal.aborted) return;
    this.timer = setTimeout(() => {
      // A run still going at SYNC_HOUR (a long crawl) is left alone; tomorrow's will catch up.
      if (!this.current) this.launch({ owned: true, backup: true });
      this.scheduleNightly();
    }, msUntilHour(this.config.syncHour));
    this.timer.unref();
  }

  private launch(what: { owned: boolean; backup: boolean }): void {
    this.run = new AbortController();
    this.backupDue = what.backup;
    this.current = this.pipeline(what, AbortSignal.any([this.controller.signal, this.run.signal]))
      .catch(() => {}) // aborted
      .finally(() => {
        this.current = null;
      });
  }

  /** The owner first, whose failures fail the job; a friend's are kept on their own page. */
  private people(): User[] {
    const { steamId } = this.config;
    return listUsers(this.db).sort((a, b) => Number(b.steamId === steamId) - Number(a.steamId === steamId));
  }

  private async syncOwned(apiKey: string, signal: AbortSignal): Promise<unknown> {
    let own: unknown = null;
    let failure: unknown = null;
    const friends = { synced: 0, failed: 0 };
    for (const user of this.people()) {
      const isOwner = user.steamId === this.config.steamId;
      try {
        const result = await syncOwnedGames(this.db, apiKey, user.steamId, signal);
        // Today's totals, after the sync so they include it.
        const snapshot = recordSnapshot(this.db, user.steamId).day;
        recordSync(this.db, user.steamId, null);
        if (isOwner) own = { ...result, snapshot };
        else friends.synced++;
      } catch (err) {
        if (signal.aborted) throw err;
        recordSync(this.db, user.steamId, err instanceof Error ? err.message : String(err));
        if (isOwner) failure = err;
        else friends.failed++;
      }
    }
    if (failure) throw failure;
    return friends.synced + friends.failed ? { ...(own as object), friends } : own;
  }

  private async crawlAchievements(stores: AchievementStores, signal: AbortSignal): Promise<unknown> {
    let own: unknown = null;
    let failure: unknown = null;
    const friends = { fetched: 0, failed: 0 };
    for (const user of this.people()) {
      const isOwner = user.steamId === this.config.steamId;
      try {
        const result = await stores.for(user.steamId).crawlPlayed(achievementsSince(), { signal });
        if (isOwner) own = result;
        else {
          friends.fetched += result.fetched;
          friends.failed += result.failed;
        }
      } catch (err) {
        if (signal.aborted) throw err;
        if (isOwner) failure = err;
        else friends.failed++;
      }
    }
    if (failure) throw failure;
    return friends.fetched + friends.failed ? { ...(own as object), friends } : own;
  }

  private async pipeline(what: { owned: boolean; backup: boolean }, signal: AbortSignal): Promise<void> {
    const { steamApiKey, steamId } = this.config;
    const opts: CrawlOptions = { ...this.crawl, signal };
    if (what.owned && steamApiKey && steamId) {
      await this.jobs.run("owned", () => this.syncOwned(steamApiKey, signal), signal);
    }
    await this.jobs.run("tags", async () => ({ tags: await refreshTagNames(this.db, this.jobs.lastOk("tags"), opts) }), signal);
    await this.jobs.run("store-items", () => crawlStoreItems(this.db, opts), signal);
    const { igdbClientId, igdbClientSecret } = this.config;
    if (igdbClientId && igdbClientSecret) {
      await this.jobs.run("igdb", () => crawlIgdb(this.db, igdbClientId, igdbClientSecret, { signal }), signal);
    }
    if (this.achievements) {
      const store = this.achievements;
      await this.jobs.run("achievements", () => this.crawlAchievements(store, signal), signal);
    }
    if (this.images && this.config.imagePrefill && steamId) {
      const images = this.images;
      await this.jobs.run(
        "images",
        async () => {
          const total = { fetched: 0, missing: 0, stoppedAtCap: false };
          for (const user of this.people()) {
            const r = await prefillCapsules(images, this.db, user.steamId, { signal, delayMs: 100, sleep });
            total.fetched += r.fetched;
            total.missing += r.missing;
            total.stoppedAtCap ||= r.stoppedAtCap;
          }
          return total;
        },
        signal,
      );
    }
    if (what.backup) {
      await this.jobs.run(
        "backup",
        () => ({ file: backupDatabase(this.db, this.config.backupDir, this.config.backupKeep) }),
        signal,
      );
      this.backupDue = false;
    }
    // Only matters once someone else can look.
    if (steamApiKey && steamId && this.people().length > 1) {
      await this.jobs.run("private-games", () => checkPrivateGames(this.db, steamApiKey, steamId, { signal }), signal);
    }
    await this.jobs.run("store-details", () => crawlAppDetails(this.db, opts), signal);
  }
}
