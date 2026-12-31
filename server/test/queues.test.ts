import { beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { createApp } from "../src/app.ts";
import { openDatabase } from "../src/db.ts";

const tokens = { navidrome: "n".repeat(24), jellyfin: "j".repeat(24) };
let db: Database;
let handle: ReturnType<typeof createApp>;
const me = { Cookie: "backspin_session=s", "X-Backspin-Viewer": "1" };
beforeEach(async () => {
  for (const list of Object.values(held)) list.length = 0;
  db = openDatabase(":memory:");
  const url = "http://127.0.0.1:9";
  handle = createApp({ port: 0, dataDir: "", webDir: "", secureCookies: false, behindProxy: false,
    servers: { navidrome: { url, token: tokens.navidrome }, jellyfin: { url, token: tokens.jellyfin } } }, db);
  const T = Date.UTC(2026, 5, 1);
  await plugin("navidrome", "plays", { plays: [{ feed: "live", id: "1", user: { key: "k" }, startedAt: T, endedAt: T + 60_000, playedMs: 60_000, item: item("n1", "One") }] });
  await plugin("navidrome", "users", { users: [{ key: "k", name: "sam" }] });
  db.run("INSERT INTO accounts (person_id, server, user_id, username) VALUES (1, 'jellyfin', 'u', 'sam')");
  db.run("INSERT INTO persons (created_at) VALUES (0)");
  db.run("INSERT INTO accounts (person_id, server, user_id, username) VALUES (2, 'jellyfin', 'other', 'alex')");
  for (const [name, account] of [["s", 1], ["alex", 3]] as const) {
    db.query("INSERT INTO sessions VALUES (?, ?, ?)").run(createHash("sha256").update(name).digest("hex"), account, Date.now() + 1e6);
  }
});
async function call(path: string, body?: unknown, headers: Record<string, string> = me) {
  const response = await handle(new Request(`http://x/api/${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: response.status, body: (await response.json()) as any };
}
const plugin = (server: keyof typeof tokens, path: string, body: unknown) => call(`plugin/${path}`, body, { Authorization: `Bearer ${tokens[server]}` });
const item = (id: string, title: string) => ({ id, title, artist: "Band", album: "Album", durationMs: 200_000 });
/** Work handed over together with the last answer, as a real plugin gets it. */
const held: Record<string, any[]> = {};
/** Answers the next work with `result` and returns what was asked. */
async function answer(server: keyof typeof tokens, result: unknown, kind: string) {
  const [work] = held[server]?.length ? held[server]!.splice(0, 1) : (await plugin(server, "work", {})).body.work;
  expect(work.kind).toBe(kind);
  (held[server] ??= []).push(...(await plugin(server, "work", { done: [{ id: work.id, result }] })).body.work);
  return work;
}
const saved = (titles: string[], index = 1, positionMs = 42_000) =>
  ({ places: [{ id: "saved", name: "Feishin", receives: true, index, positionMs, items: titles.map((t, n) => item(`n${n + 1}`, t)) }] });
const web = (over: object = {}) => ({ places: [{ id: "web", name: "Laptop", receives: true, playing: false, items: [], index: 0, positionMs: 0, ...over }] });
async function look(navidrome: object, jellyfin: object) {
  await call("queues", {});
  // One request may bring back both kinds of work, but each server has its own.
  await answer("navidrome", navidrome, "queue-read");
  await answer("jellyfin", jellyfin, "queue-read");
}
const toWeb = { from: { server: "navidrome", id: "saved" }, to: { server: "jellyfin", id: "web" } };

test("shows what is on each device, and says who has not answered", async () => {
  expect((await call("queues", {})).body.waiting).toEqual(["jellyfin", "navidrome"]);
  await answer("navidrome", saved(["One", "Two", "Three"]), "queue-read");
  const { body } = await call("queues");
  expect(body.waiting).toEqual(["jellyfin"]);
  expect(body.places).toEqual([{
    server: "navidrome", id: "saved", name: "Feishin", playing: false, receives: true, whole: true, changedAt: null, index: 1, positionMs: 42_000,
    length: 3, current: { title: "Two", artist: "Band" },
  }]);
});

test("moves a queue to the other server with its place, naming what is missing", async () => {
  await look(saved(["One", "Two", "Three"]), web());
  const { body } = await call("queues/move", toWeb);
  expect(body.state).toBe("looking");
  const find = await answer("jellyfin", { found: [[item("j1", "One")], [item("j2", "Two")], []] }, "queue-find");
  expect(find.tracks.map((t: any) => t.title)).toEqual(["One", "Two", "Three"]);
  const load = await answer("jellyfin", {}, "queue-load");
  expect(load).toMatchObject({ place: "web", songs: ["j1", "j2"], index: 1, positionMs: 42_000, user: { id: "u" } });
  expect((await call(`queues/move?id=${body.id}`)).body).toMatchObject({ state: "done", missing: [{ title: "Three", artist: "Band" }], startsWith: null, canUndo: false });
});

test("a missing current track gives way to the next one, from its beginning", async () => {
  await look(saved(["One", "Two", "Three"]), web());
  const { body } = await call("queues/move", toWeb);
  await answer("jellyfin", { found: [[item("j1", "One")], [], [item("j3", "Three")]] }, "queue-find");
  expect(await answer("jellyfin", {}, "queue-load")).toMatchObject({ songs: ["j1", "j3"], index: 1, positionMs: 0 });
  expect((await call(`queues/move?id=${body.id}`)).body.startsWith).toBe("Three");
  // Nothing left from here on.
  const again = await call("queues/move", toWeb);
  await answer("jellyfin", { found: [[item("j1", "One")], [], []] }, "queue-find");
  expect((await call(`queues/move?id=${again.body.id}`)).body).toMatchObject({ state: "failed" });
});

test("a device that is playing is asked about first, and its queue can be put back", async () => {
  await look(saved(["One"], 0), web({ playing: true, items: [item("j8", "Old"), item("j9", "Older")], index: 1, positionMs: 5000 }));
  expect(await call("queues/move", toWeb)).toMatchObject({ status: 409, body: { playing: true } });
  const { body } = await call("queues/move", { ...toWeb, interrupt: true });
  await answer("jellyfin", { found: [[item("j1", "One")]] }, "queue-find");
  // What the plugin found when it replaced the queue is what can be put back.
  expect((await answer("jellyfin", { before: { songs: ["j8", "j9"], index: 1, positionMs: 5000 } }, "queue-load")).interrupt).toBe(true);
  expect((await call(`queues/move?id=${body.id}`)).body.canUndo).toBe(true);
  expect((await call("queues/undo", { id: body.id })).status).toBe(200);
  expect(await answer("jellyfin", {}, "queue-load")).toMatchObject({ songs: ["j8", "j9"], index: 1, positionMs: 5000 });
  expect((await call("queues/undo", { id: body.id })).status).toBe(409);
});

test("a device that started playing meanwhile is left alone", async () => {
  await look(saved(["One"], 0), web());
  const { body } = await call("queues/move", toWeb);
  await answer("jellyfin", { found: [[item("j1", "One")]] }, "queue-find");
  const [load] = held.jellyfin!.splice(0, 1);
  expect(load.interrupt).toBe(false);
  await plugin("jellyfin", "work", { done: [{ id: load.id, error: "playing" }] });
  expect((await call(`queues/move?id=${body.id}`)).body).toMatchObject({ state: "failed", playing: true });
});

test("putting a queue back can be tried again if it fails", async () => {
  await look(saved(["One"], 0), web());
  const { body } = await call("queues/move", toWeb);
  await answer("jellyfin", { found: [[item("j1", "One")]] }, "queue-find");
  await answer("jellyfin", { before: { songs: ["j8"], index: 0, positionMs: 0 } }, "queue-load");
  await call("queues/undo", { id: body.id });
  const [load] = (await plugin("jellyfin", "work", {})).body.work;
  await plugin("jellyfin", "work", { done: [{ id: load.id, error: "gone" }] });
  expect((await call(`queues/move?id=${body.id}`)).body.canUndo).toBe(true);
});

test("a queue is not put back into an account that was disconnected", async () => {
  await look(saved(["One"], 0), web());
  const { body } = await call("queues/move", toWeb);
  await answer("jellyfin", { found: [[item("j1", "One")]] }, "queue-find");
  await answer("jellyfin", { before: { songs: ["j8"], index: 0, positionMs: 0 } }, "queue-load");
  await call("unlink", { server: "jellyfin" });
  expect((await call("queues/undo", { id: body.id })).status).toBe(409);
});

test("a load that nobody answered is given up, and none survives a restart", async () => {
  await look(saved(["One"], 0), web());
  const { body } = await call("queues/move", toWeb);
  await answer("jellyfin", { found: [[item("j1", "One")]] }, "queue-find");
  db.run("UPDATE work SET taken_at = taken_at - 61000");
  expect((await plugin("jellyfin", "work", {})).body.work).toEqual([]);
  expect((await call(`queues/move?id=${body.id}`)).body.state).toBe("failed");
  await call("queues", {});
  createApp({ port: 0, dataDir: "", webDir: "", secureCookies: false, behindProxy: false, servers: {} }, db);
  expect(db.query("SELECT count(*) n FROM work").get()).toEqual({ n: 0 });
});

test("a very long queue shows its real place, and equal names are told apart", async () => {
  const long = saved(Array.from({ length: 500 }, (_, n) => `Song ${n}`), 499);
  Object.assign(long.places[0]!, { skipped: 2, total: 502 });
  await look(long, { places: [web().places[0], { ...web().places[0]!, id: "web2" }] });
  const { places } = (await call("queues")).body;
  expect(places.map((p: any) => p.name)).toEqual(["Laptop (1)", "Laptop (2)", "Feishin"]);
  expect(places[2]).toMatchObject({ index: 501, length: 502, current: { title: "Song 499" } });
});

test("within one server nothing is looked up, and the old device is paused", async () => {
  const phone = { id: "phone", name: "Phone", receives: true, playing: true, index: 0, positionMs: 9000, items: [item("j1", "One")] };
  await look(saved([]), { places: [phone, web().places[0]] });
  await call("queues/move", { from: { server: "jellyfin", id: "phone" }, to: { server: "jellyfin", id: "web" } });
  expect(await answer("jellyfin", {}, "queue-load")).toMatchObject({ place: "web", songs: ["j1"], positionMs: 9000 });
  expect(await answer("jellyfin", {}, "queue-pause")).toMatchObject({ place: "phone" });
});

test("other people cannot see or move a queue, and errors reach the owner", async () => {
  await look(saved(["One"], 0), web());
  const { body } = await call("queues/move", toWeb);
  const alex = { Cookie: "backspin_session=alex", "X-Backspin-Viewer": "3" };
  expect((await call(`queues/move?id=${body.id}`, undefined, alex)).status).toBe(404);
  expect((await call("queues", undefined, alex)).body.places).toEqual([]);
  expect((await call("queues/move", toWeb, alex)).status).toBe(400);
  const [work] = (await plugin("jellyfin", "work", {})).body.work;
  await plugin("jellyfin", "work", { done: [{ id: work.id, error: "That device is not connected any more" }] });
  expect((await call(`queues/move?id=${body.id}`)).body.error).toBe("That device is not connected any more");
  // Nonsense from a plugin is a failure, not a crash.
  await call("queues", {});
  const [read] = (await plugin("navidrome", "work", {})).body.work;
  expect((await plugin("navidrome", "work", { done: [{ id: read.id, result: { places: [{ id: 5 }] } }] })).status).toBe(200);
  expect((await call("queues")).body.problems[0].error).toContain("unexpected");
});
