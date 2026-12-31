import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { openDatabase } from "./db.ts";

process.umask(0o077);
let config;
try {
  config = loadConfig();
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
mkdirSync(config.dataDir, { recursive: true });
const db = openDatabase(join(config.dataDir, "backspin.db"));
const server = Bun.serve({ port: config.port, idleTimeout: 60, fetch: createApp(config, db) });
console.log(`backspin is listening on port ${server.port}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await server.stop();
    db.close();
    process.exit(0);
  });
}
