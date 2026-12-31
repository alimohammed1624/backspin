import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.ts";
import { flushToDisk, openDatabase } from "../src/db.ts";

test("accepted plays are on disk, and an unchanged user list writes nothing", async () => {
  const folder = mkdtempSync(join(tmpdir(), "backspin-db-"));
  try {
    const path = join(folder, "backspin.db");
    const db = openDatabase(path);
    const token = "n".repeat(24);
    const handle = createApp(
      { port: 0, dataDir: "", webDir: "", secureCookies: false, behindProxy: false, servers: { navidrome: { url: "http://127.0.0.1:9", token } } }, db);
    const send = async (route: string, body: unknown) => (await handle(new Request(`http://x/api/plugin/${route}`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    }))).status;
    const T = Date.UTC(2026, 0, 1);
    expect(await send("plays", { plays: [{ feed: "live", id: "1", user: { key: "k" }, startedAt: T, endedAt: T + 60_000, playedMs: 60_000, item: { id: "a", title: "A" } }] })).toBe(200);
    // A second connection sees it without the first one closing.
    expect(openDatabase(path).query("SELECT count(*) n FROM observations").get()).toEqual({ n: 1 });
    const users = { users: [{ key: "k", name: "sam", markers: [] }] };
    expect(await send("users", users)).toBe(200);
    const writes = () => (db.query("SELECT total_changes() n").get() as { n: number }).n;
    const before = writes();
    expect(await send("users", users)).toBe(200);
    expect(writes()).toBe(before);
    await flushToDisk(db);
    await flushToDisk(openDatabase(":memory:"));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
