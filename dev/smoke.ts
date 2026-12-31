#!/usr/bin/env bun
// Checks a running dev stack end to end. Usage: bun dev/smoke.ts [--port 14680]
// Start from a fresh stack: the counts below assume no earlier plays.
import assert from "node:assert/strict";
import { parseArgs } from "node:util";

const { values } = parseArgs({ args: Bun.argv.slice(2), options: { port: { type: "string", default: "14680" } } });
const port = Number(values.port);
const [backspin, navidrome, jellyfin] = [0, 1, 2].map((n) => `http://127.0.0.1:${port + n}`);
const jellyfinClient = 'MediaBrowser Client="smoke", Device="smoke", DeviceId="smoke", Version="1"';

async function request(url: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status, body: text ? JSON.parse(text) : null,
    cookie: response.headers.get("Set-Cookie")?.split(";")[0] ?? "",
  };
}
const plugin = (server: string) => ({
  Authorization: `Bearer ${server === "navidrome" ? "dev-navidrome-token-0000000000" : "dev-jellyfin-token-00000000000"}`,
});
const step = (name: string) => console.log(`ok  ${name}`);

const { token } = (await request(`${navidrome}/auth/login`, { username: "sam", password: "sam-demo" })).body;
const songs = (await request(`${navidrome}/api/song`, undefined, { "X-ND-Authorization": `Bearer ${token}` })).body as any[];
const jelly = (await request(`${jellyfin}/Users/AuthenticateByName`, { Username: "sam", Pw: "sam-demo" }, { Authorization: jellyfinClient })).body;
const jellyAuth = { Authorization: `${jellyfinClient}, Token="${jelly.AccessToken}"` };
const items = (await request(`${jellyfin}/Items?Recursive=true&IncludeItemTypes=Audio&Fields=Path,ProviderIds`, undefined, jellyAuth)).body.Items as any[];
assert.equal(songs.length, 10);
assert.equal(items.length, 10);

const start = Date.UTC(2026, 5, 1, 12);
const at = (path: string) => start + [...songs].map((s) => s.path).sort().findIndex((p) => path.endsWith(p)) * 600_000;
const fromNavidrome = songs.map((s) => ({
  feed: "live", id: `smoke-n-${s.id}`, user: { key: "smoke-sam" }, startedAt: at(s.path), endedAt: at(s.path) + s.duration * 1000, playedMs: s.duration * 1000, client: "smoke",
  item: { id: s.id, title: s.title, artist: s.artist, albumArtist: s.albumArtist, album: s.album, durationMs: s.duration * 1000, path: s.path, mbid: s.mbzRecordingID },
}));
const fromJellyfin = items.map((i) => ({
  feed: "live", id: `smoke-j-${i.Id}`, user: { id: jelly.User.Id, name: "sam" }, startedAt: at(i.Path) + 2000, endedAt: at(i.Path) + 2000 + i.RunTimeTicks / 10_000, playedMs: i.RunTimeTicks / 10_000, client: "smoke",
  item: { id: i.Id, title: i.Name, artist: i.Artists.join("; "), albumArtist: i.AlbumArtist, album: i.Album, durationMs: i.RunTimeTicks / 10_000, path: i.Path, mbid: i.ProviderIds?.MusicBrainzRecording },
}));
for (const [server, plays] of [["navidrome", fromNavidrome], ["jellyfin", fromJellyfin]] as const) {
  const { status, body } = await request(`${backspin}/api/plugin/plays`, { plays }, plugin(server));
  assert.equal(status, 200);
  assert.deepEqual(body.rejected, []);
  assert.equal(body.added + body.known, 10);
}
step("both servers' tracks are accepted");

const { cookie, body: { viewer } } = await request(`${backspin}/api/login`, { server: "navidrome", username: "sam", password: "sam-demo" });
const auth = { Cookie: cookie, "X-Backspin-Viewer": String(viewer) };
// What the Navidrome plugin does: find the marker that signing in left, report it, then remove it.
const subsonic = "u=sam&p=sam-demo&v=1.16.1&c=smoke&f=json";
const bookmarks = (await request(`${navidrome}/rest/getBookmarks?${subsonic}`)).body["subsonic-response"].bookmarks.bookmark ?? [];
const marks = bookmarks.filter((b: any) => b.comment?.startsWith("backspin:"));
const markers = marks.map((b: any) => b.comment.slice("backspin:".length));
const report = await request(`${backspin}/api/plugin/users`, { users: [{ key: "smoke-sam", name: "sam", markers }] }, plugin("navidrome"));
assert.deepEqual(report.body, { done: markers });
for (const b of marks) await request(`${navidrome}/rest/deleteBookmark?${subsonic}&id=${b.entry.id}`);
step("signing in proves which Navidrome user this is");
const me = (await request(`${backspin}/api/me`, undefined, auth)).body;
if (me.accounts.length === 1) {
  const code = (await request(`${backspin}/api/quick-connect`, {}, auth)).body;
  assert.equal((await request(`${backspin}/api/quick-connect/finish`, { id: code.id, link: true }, auth)).status, 202);
  assert.equal((await request(`${jellyfin}/QuickConnect/Authorize?code=${code.code}`, {}, jellyAuth)).status, 200);
  assert.equal((await request(`${backspin}/api/quick-connect/finish`, { id: code.id, link: true }, auth)).body.accounts.length, 2);
}
step("Quick Connect links the Jellyfin account");

const { listens } = (await request(`${backspin}/api/listens`, undefined, auth)).body;
assert.equal(listens.length, 10);
for (const l of listens) assert.deepEqual(l.feeds, ["jellyfin-live", "navidrome-live"], `${l.title} by ${l.artist} was not matched`);
step("the same play on both servers counts once, for every track");

const alex = await request(`${backspin}/api/login`, { server: "navidrome", username: "alex", password: "alex-demo" });
assert.equal(alex.body.history.listens, 0);
step("another user sees none of it");
