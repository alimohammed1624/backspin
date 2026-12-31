#!/usr/bin/env bun
// Saves a rewind as a playlist on both real servers. Needs a fresh `bun dev/stack.ts up --plugins`.
//   bun dev/playlists.ts [--port 14680]
import assert from "node:assert/strict";
import { parseArgs } from "node:util";

const { values } = parseArgs({ args: Bun.argv.slice(2), options: { port: { type: "string", default: "14680" } } });
const port = Number(values.port);
const [backspin, navidrome, jellyfin] = [0, 1, 2].map((n) => `http://127.0.0.1:${port + n}`);
const step = (name: string) => console.log(`ok  ${name}`);

async function json(url: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${url} gave ${response.status}: ${text.slice(0, 300)}`);
  return { body: text ? JSON.parse(text) : null, cookie: response.headers.get("Set-Cookie")?.split(";")[0] ?? "" };
}
async function eventually<T>(check: () => Promise<T>, seconds = 200): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > end) throw error;
      await Bun.sleep(1000);
    }
  }
}
const subsonic = async (user: string, method: string, params: Record<string, string> = {}) => {
  const query = new URLSearchParams({ u: user, p: `${user}-demo`, v: "1.16.1", c: "TestPlayer", f: "json", ...params });
  const answer = (await json(`${navidrome}/rest/${method}?${query}`)).body["subsonic-response"];
  assert.equal(answer.status, "ok", `${method}: ${answer.error?.message}`);
  return answer;
};
const jellyfinAs = async (user: string) => {
  const client = `MediaBrowser Client="test", Device="test", DeviceId="playlists-${user}", Version="1"`;
  const { AccessToken, User } = (await json(`${jellyfin}/Users/AuthenticateByName`, { Username: user, Pw: `${user}-demo` }, { Authorization: client })).body;
  const headers = { Authorization: `${client}, Token="${AccessToken}"` };
  const playlists = async () => (await json(`${jellyfin}/Items?Recursive=true&IncludeItemTypes=Playlist&userId=${User.Id}`, undefined, headers)).body.Items as any[];
  const songs = async (id: string) => (await json(`${jellyfin}/Playlists/${id}/Items?userId=${User.Id}`, undefined, headers)).body.Items.map((i: any) => i.Name);
  return { playlists, songs };
};

// Three tracks, most played first. "Intro" exists twice, by different bands.
const songs = (await subsonic("sam", "search3", { query: "", songCount: "50" })).searchResult3.song as any[];
const track = (title: string, artist: string) => songs.find((s) => s.title === title && s.artist === artist).id;
const hour = 3_600_000;
const now = Math.floor(Date.now() / 1000) * 1000;
const plays: [string, number][] = [[track("Slow Tide", "Paper Lanterns"), 3], [track("がんばれ", "夜のラジオ"), 2], [track("Intro", "Tyler & The Keys"), 1]];
let n = 0;
for (const [id, times] of plays) for (let i = 0; i < times; i++) await subsonic("sam", "scrobble", { id, time: String(now - ++n * hour), submission: "true" });

const { cookie, body } = await json(`${backspin}/api/login`, { server: "navidrome", username: "sam", password: "sam-demo" });
const me = { Cookie: cookie, "X-Backspin-Viewer": String(body.viewer) };
await json(`${backspin}/api/link`, { server: "jellyfin", username: "sam", password: "sam-demo" }, me);
await eventually(async () => assert.equal((await json(`${backspin}/api/me`, undefined, me)).body.history.listens, 6));

const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const period = { from: day(now - 48 * hour), to: day(now), timezone: "UTC" };
async function save(server: string, name: string) {
  const began = Date.now();
  const { id } = (await json(`${backspin}/api/playlist`, { server, name, ...period }, me)).body;
  const state = await eventually(async () => {
    const { body } = await json(`${backspin}/api/playlist?id=${id}`, undefined, me);
    assert.ok(body.state === "done" || body.state === "failed", `still ${body.state}`);
    return body;
  });
  assert.equal(state.error, null);
  return { ...state, seconds: (Date.now() - began) / 1000 };
}
const expected = ["Slow Tide", "がんばれ", "Intro"];

const first = await save("navidrome", "My rewind");
assert.deepEqual([first.saved, first.missing], [3, []]);
const mine = (await subsonic("sam", "getPlaylists")).playlists.playlist as any[];
assert.deepEqual(mine.map((p) => [p.name, p.songCount, p.public ?? false]), [["My rewind", 3, false]]);
const entries = (await subsonic("sam", "getPlaylist", { id: mine[0].id })).playlist.entry as any[];
assert.deepEqual(entries.map((e) => e.title), expected);
assert.equal(entries[2].artist, "Tyler & The Keys");
assert.deepEqual((await subsonic("alex", "getPlaylists")).playlists.playlist ?? [], []);
step(`Navidrome has the playlist in order, and only for its owner (${first.seconds.toFixed(1)} s)`);

const [sam, alex] = [await jellyfinAs("sam"), await jellyfinAs("alex")];
const second = await save("jellyfin", "My rewind");
assert.deepEqual([second.saved, second.missing], [3, []]);
const there = await sam.playlists();
assert.deepEqual(there.map((p) => p.Name), ["My rewind"]);
assert.deepEqual(await sam.songs(there[0].Id), expected);
assert.deepEqual(await alex.playlists(), []);
step(`Jellyfin has it too, though nothing was ever played there (${second.seconds.toFixed(1)} s)`);

for (let i = 0; i < 4; i++) await subsonic("sam", "scrobble", { id: plays[2]![0], time: String(now - (10 + i) * hour), submission: "true" });
await eventually(async () => assert.equal((await json(`${backspin}/api/me`, undefined, me)).body.history.listens, 10));
await save("navidrome", "Renamed");
await save("jellyfin", "Renamed");
const updated = ["Intro", "Slow Tide", "がんばれ"];
const after = (await subsonic("sam", "getPlaylists")).playlists.playlist as any[];
assert.deepEqual(after.map((p) => p.name), ["Renamed"]);
assert.deepEqual(((await subsonic("sam", "getPlaylist", { id: after[0].id })).playlist.entry as any[]).map((e) => e.title), updated);
const afterThere = await sam.playlists();
assert.deepEqual(afterThere.map((p) => p.Name), ["Renamed"]);
assert.deepEqual(await sam.songs(afterThere[0].Id), updated);
step("saving again updates both playlists instead of adding more");

await subsonic("sam", "deletePlaylist", { id: after[0].id });
await save("navidrome", "Back again");
assert.deepEqual(((await subsonic("sam", "getPlaylists")).playlists.playlist as any[]).map((p) => p.name), ["Back again"]);
step("a playlist deleted in Navidrome is made anew");
