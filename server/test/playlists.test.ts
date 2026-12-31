import { beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { createApp } from "../src/app.ts";
import { openDatabase } from "../src/db.ts";

const tokens = { navidrome: "n".repeat(24), jellyfin: "j".repeat(24) };
let db: Database;
let handle: ReturnType<typeof createApp>;
beforeEach(() => {
  db = openDatabase(":memory:");
  const url = "http://127.0.0.1:9";
  handle = createApp({ port: 0, dataDir: "", webDir: "", secureCookies: false, behindProxy: false,
    servers: { navidrome: { url, token: tokens.navidrome }, jellyfin: { url, token: tokens.jellyfin } } }, db);
});
async function call(path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await handle(new Request(`http://x/api/${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: response.status, body: (await response.json()) as any };
}
const plugin = (server: keyof typeof tokens, path: string, body: unknown) => call(`plugin/${path}`, body, { Authorization: `Bearer ${tokens[server]}` });
const T = Date.UTC(2026, 5, 1, 12);
const item = (id: string, title: string) => ({ id, title, artist: "Band", album: "Album", durationMs: 200_000 });
const play = (n: number, title: string) => ({ feed: "live", id: `p${n}`, user: { key: "k", id: "u", name: "sam" }, startedAt: T + n * 1e6, endedAt: T + n * 1e6 + 60_000, playedMs: 60_000, item: item(`n-${title}`, title) });

/** Sam plays One twice, and Two and Three once, in Navidrome. Both accounts belong to one person. */
async function sam() {
  await plugin("navidrome", "plays", { plays: [play(1, "One"), play(2, "One"), play(3, "Two"), play(4, "Three")] });
  await plugin("navidrome", "users", { users: [{ key: "k", name: "sam" }] });
  db.run("INSERT INTO accounts (person_id, server, user_id, username) VALUES (1, 'jellyfin', 'u', 'sam')");
  db.query("INSERT INTO sessions VALUES (?, 1, ?)").run(createHash("sha256").update("s").digest("hex"), Date.now() + 1e6);
  return { Cookie: "backspin_session=s", "X-Backspin-Viewer": "1" };
}
const june = { from: "2026-06-01", to: "2026-06-30", timezone: "UTC", name: "June" };

test("the most played tracks are found, saved in order, and updated the next time", async () => {
  const me = await sam();
  const asked = await call("playlist", { ...june, server: "navidrome" }, me);
  expect(asked.body).toMatchObject({ state: "looking", name: "June" });
  const [find] = (await plugin("navidrome", "work", {})).body.work;
  expect(find).toMatchObject({ kind: "playlist-find", user: { key: "k" } });
  expect(find.tracks.map((t: any) => [t.id, t.title])).toEqual([["n-One", "One"], ["n-Two", "Two"], ["n-Three", "Three"]]);
  // Two was deleted and is there again under a new ID. Three is gone.
  const found = [[item("n-One", "One")], [item("new-2", "Two"), item("x", "Two (Live)")], []];
  const [save] = (await plugin("navidrome", "work", { done: [{ id: find.id, result: { found } }] })).body.work;
  expect(save).toMatchObject({ kind: "playlist-save", playlistId: null, name: "June", songs: ["n-One", "new-2"] });
  await plugin("navidrome", "work", { done: [{ id: save.id, result: { playlistId: "pl" } }] });
  expect((await call(`playlist?id=${asked.body.id}`, undefined, me)).body).toEqual({
    id: asked.body.id, name: "June", state: "done", error: null, saved: 2, missing: [{ title: "Three", artist: "Band" }],
  });

  const again = await call("playlist", { ...june, name: "June again", server: "navidrome" }, me);
  expect(again.body.id).toBe(asked.body.id);
  const [refind] = (await plugin("navidrome", "work", {})).body.work;
  const [resave] = (await plugin("navidrome", "work", { done: [{ id: refind.id, result: { found: [[item("n-One", "One")], [], []] } }] })).body.work;
  expect(resave).toMatchObject({ playlistId: "pl", name: "June again", songs: ["n-One"] });
  // The server found out only now that the file is gone.
  await plugin("navidrome", "work", { done: [{ id: resave.id, result: { playlistId: "pl", songs: [] } }] });
  const { body } = await call(`playlist?id=${again.body.id}`, undefined, me);
  expect([body.saved, body.missing.map((t: any) => t.title)]).toEqual([0, ["Two", "Three", "One"]]);
});

test("tracks never played on the other server are matched there by description", async () => {
  const me = await sam();
  await call("playlist", { ...june, server: "jellyfin" }, me);
  const [find] = (await plugin("jellyfin", "work", {})).body.work;
  expect(find.user).toEqual({ id: "u" });
  expect(find.tracks[0]).toEqual({ id: null, title: "One", artist: "Band" });
  const found = [[{ ...item("j-wrong", "One"), artist: "Another" }, item("j-1", "One")], [{ ...item("j-2", "Two"), durationMs: 90_000 }], []];
  const [save] = (await plugin("jellyfin", "work", { done: [{ id: find.id, result: { found } }] })).body.work;
  expect(save.songs).toEqual(["j-1"]);
});

test("a tag corrected while tracks are looked up does not strand the playlist", async () => {
  const me = await sam();
  await plugin("navidrome", "plays", { plays: [{ ...play(9, "Tow"), item: item("n-Two-b", "Tow") }] });
  const asked = await call("playlist", { ...june, server: "navidrome" }, me);
  const [find] = (await plugin("navidrome", "work", {})).body.work;
  // Now it turns out to be Two after all.
  await plugin("navidrome", "plays", { plays: [{ ...play(10, "Two"), item: item("n-Two-b", "Two") }] });
  const found = find.tracks.map((t: any) => [item(t.id, t.title === "Tow" ? "Two" : t.title)]);
  const [save] = (await plugin("navidrome", "work", { done: [{ id: find.id, result: { found } }] })).body.work;
  expect(save.songs).toContain("n-One");
  expect((await call(`playlist?id=${asked.body.id}`, undefined, me)).body.state).toBe("saving");
});

test("problems reach the person who asked", async () => {
  const me = await sam();
  expect((await call("playlist", { ...june, server: "navidrome" })).status).toBe(401);
  expect((await call("playlist", { ...june, from: "2020-01-01", to: "2020-01-31", server: "navidrome" }, me)).body.error).toBe("Nothing was played in this period");
  const { body } = await call("playlist", { ...june, server: "navidrome" }, me);
  const [find] = (await plugin("navidrome", "work", {})).body.work;
  // The other server's plugin cannot answer for it.
  await plugin("jellyfin", "work", { done: [{ id: find.id, error: "no" }] });
  await plugin("navidrome", "work", { done: [{ id: find.id, error: "It broke" }] });
  expect((await call(`playlist?id=${body.id}`, undefined, me)).body).toMatchObject({ state: "failed", error: "It broke" });
  await plugin("navidrome", "users", { users: [] });
  expect((await call("playlist", { ...june, server: "navidrome" }, me)).body.error).toContain("has not recognised you yet");
  db.run("UPDATE accounts SET person_id = (SELECT max(id) + 1 FROM persons) WHERE 0");
  expect((await call("playlist?id=999", undefined, me)).status).toBe(404);
});

test("a waiting plugin hears about work at once, and work is not handed out twice", async () => {
  const me = await sam();
  const waiting = plugin("navidrome", "work", { waitSeconds: 5 });
  await Bun.sleep(20);
  const began = performance.now();
  await call("playlist", { ...june, server: "navidrome" }, me);
  expect((await waiting).body.work).toHaveLength(1);
  expect(performance.now() - began).toBeLessThan(500);
  expect((await plugin("navidrome", "work", {})).body.work).toEqual([]);
  db.run("UPDATE work SET taken_at = taken_at - 61000");
  expect((await plugin("navidrome", "work", {})).body.work).toHaveLength(1);
  db.run("UPDATE work SET created_at = 0, taken_at = 0");
  expect((await plugin("navidrome", "work", {})).body.work).toEqual([]);
  expect((await call("playlist?id=1", undefined, me)).body.error).toContain("did not answer");
});
