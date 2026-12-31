import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createApp, MAX_UPLOAD_BYTES } from "./app.ts";
import { loadConfig } from "./config.ts";
import { checkpointInBackground, openDatabase } from "./db.ts";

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
checkpointInBackground(db);
const handle = createApp(config, db);
const server = Bun.serve({
  port: config.port, idleTimeout: 60, maxRequestBodySize: MAX_UPLOAD_BYTES + 1024,
  fetch: (request, bun) => {
    // Only the last address was added by our own proxy. The caller can make up the others.
    const forwarded = config.behindProxy ? request.headers.get("X-Forwarded-For")?.split(",").at(-1)?.trim() : undefined;
    return handle(request, forwarded || bun.requestIP(request)?.address);
  },
});
console.log(`backspin is listening on port ${server.port}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    // Plugins hold a request open while they wait for work. Everything else is done by then.
    await Promise.race([server.stop(), Bun.sleep(1500)]);
    await server.stop(true);
    db.close();
    process.exit(0);
  });
}
