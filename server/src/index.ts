import path from "node:path";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { buildApp } from "./app.js";

const config = loadConfig();
const db = openDb(path.join(config.dataDir, "backlog.db"));
const app = await buildApp(config, db, { logger: true });

if (!config.steamApiKey || !config.steamId) {
  app.log.warn("STEAM_API_KEY and STEAM_ID are not both set; the library sync is off.");
}

const shutdown = async () => {
  await app.close();
  db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ host: config.host, port: config.port });
