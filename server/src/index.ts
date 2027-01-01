import path from "node:path";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { buildApp } from "./app.js";
import { makeNotifier } from "./notify.js";
import { ensureOwner, listUsers } from "./users.js";
import { JobRunner, Scheduler } from "./sync/scheduler.js";
import { ImageCache } from "./images.js";
import { AchievementStores } from "./achievements.js";

const config = loadConfig();
const db = openDb(path.join(config.dataDir, "backlog.db"));
ensureOwner(db, config.steamId);

// The app's logger isn't built yet when the scheduler is; route through it once it is.
let log: (level: "info" | "warn", msg: string) => void = (level, msg) => console[level](msg);
const jobs = new JobRunner(db, makeNotifier(config.notifyUrl, (m) => log("warn", m)), (l, m) => log(l, m));
const images = new ImageCache(db, config.imageCacheDir, config.imageCacheMaxBytes);
const achievements = config.steamApiKey && config.steamId ? new AchievementStores(db, config.steamApiKey) : undefined;
const scheduler = new Scheduler(db, config, jobs, {}, images, achievements);
const app = await buildApp(config, db, { logger: true, sync: scheduler, images, achievements });
log = (level, msg) => app.log[level](msg);

if (!config.steamApiKey || !config.steamId) {
  app.log.warn("STEAM_API_KEY and STEAM_ID are not both set; the library sync is off.");
}

if (Boolean(config.igdbClientId) !== Boolean(config.igdbClientSecret)) {
  app.log.warn("Only one of IGDB_CLIENT_ID and IGDB_CLIENT_SECRET is set; time to beat and co-op details are off.");
}

if (config.authMode === "cloudflare-access" && !config.adminEmails.length && listUsers(db).length > 1) {
  app.log.warn("There are friends on this server but ADMIN_EMAIL isn't set, so nobody is the admin.");
}

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await scheduler.stop();
  await app.close();
  db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ host: config.host, port: config.port });
scheduler.start();
