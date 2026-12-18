import fs from "node:fs";
import path from "node:path";
import type { Db } from "./db.js";

/** Finished snapshots are named backlog-YYYYMMDD.db; a copy job should match only that. */
export const BACKUP_PATTERN = /^backlog-\d{8}\.db$/;

/** YYYYMMDD in the process's local time zone (TZ). */
export function localDateStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

/**
 * Writes a consistent snapshot of the database with VACUUM INTO. It goes to a dot-file
 * first and is renamed when complete, so a job copying `backlog-*.db` never sees a partial
 * file. Keeps the newest `keep` snapshots. Returns the snapshot's path.
 */
export function backupDatabase(db: Db, dir: string, keep: number, date = new Date()): string {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = localDateStamp(date);
  const tmp = path.join(dir, `.backlog-${stamp}.tmp`);
  const final = path.join(dir, `backlog-${stamp}.db`);
  fs.rmSync(tmp, { force: true });
  db.prepare("VACUUM INTO ?").run(tmp);
  fs.renameSync(tmp, final);

  const snapshots = fs
    .readdirSync(dir)
    .filter((f) => BACKUP_PATTERN.test(f))
    .sort()
    .reverse();
  for (const old of snapshots.slice(Math.max(keep, 1))) fs.rmSync(path.join(dir, old), { force: true });
  return final;
}
