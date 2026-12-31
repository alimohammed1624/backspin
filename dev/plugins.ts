#!/usr/bin/env bun
// Plays music through the real servers and checks what the real plugins sent.
// Needs a fresh `bun dev/stack.ts up --plugins`. Usage: bun dev/plugins.ts [--name backspin-dev] [--port 14680]
import { $ } from "bun";
import assert from "node:assert/strict";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { name: { type: "string", default: "backspin-dev" }, port: { type: "string", default: "14680" } },
});
const port = Number(values.port);
const [backspin, navidrome] = [0, 1].map((n) => `http://127.0.0.1:${port + n}`);
const step = (name: string) => console.log(`ok  ${name}`);

async function json(url: string, { body, headers = {}, method }: { body?: unknown; headers?: Record<string, string>; method?: string } = {}) {
  const response = await fetch(url, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${url} gave ${response.status}: ${text.slice(0, 200)}`);
  return { body: text ? JSON.parse(text) : null, cookie: response.headers.get("Set-Cookie")?.split(";")[0] ?? "" };
}

/** Repeats a check until it passes. The plugin works once a minute. */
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

class Listener {
  cookie = "";
  constructor(private username: string, private password: string) {}
  async subsonic(method: string, params: Record<string, string | number> = {}) {
    const query = new URLSearchParams({ u: this.username, p: this.password, v: "1.16.1", c: "TestPlayer", f: "json" });
    for (const [k, v] of Object.entries(params)) query.set(k, String(v));
    const answer = (await json(`${navidrome}/rest/${method}?${query}`)).body["subsonic-response"];
    assert.equal(answer.status, "ok", `${method}: ${answer.error?.message}`);
    return answer;
  }
  report = (mediaId: string, state: string, positionMs: number) =>
    this.subsonic("reportPlayback", { mediaId, mediaType: "song", state, positionMs, playbackRate: 1 });
  scrobble = (id: string, time: number) => this.subsonic("scrobble", { id, time, submission: "true" });
  async signIn() {
    this.cookie = (await json(`${backspin}/api/login`, { body: { server: "navidrome", username: this.username, password: this.password } })).cookie;
  }
  listens = async (): Promise<any[]> => (await json(`${backspin}/api/listens?limit=1000`, { headers: { Cookie: this.cookie } })).body.listens;
  bookmarks = async (): Promise<any[]> => (await this.subsonic("getBookmarks")).bookmarks.bookmark ?? [];
}

const now = () => Math.floor(Date.now() / 1000) * 1000;
const day = 86_400_000;
const sam = new Listener("sam", "sam-demo");
const alex = new Listener("alex", "alex-demo");
const songs = (await sam.subsonic("search3", { query: "", songCount: 50 })).searchResult3.song as any[];
const [tide, ferry] = [songs.find((s) => s.title === "Slow Tide"), songs.find((s) => s.title === "Ferry Song")];

await Promise.all([sam.scrobble(tide.id, now() - day), alex.scrobble(ferry.id, now() - 2 * day)]);
await sam.signIn();
await eventually(async () => assert.equal((await sam.listens()).length, 1));
assert.deepEqual((await sam.listens())[0].feeds, ["navidrome-history"]);
assert.deepEqual(await sam.bookmarks(), []);
step("signing in connects past scrobbles, and the bookmark is removed again");

await sam.report(ferry.id, "starting", 0);
await sam.report(ferry.id, "playing", 0);
await Bun.sleep(4000);
await sam.report(ferry.id, "paused", 4000);
await Bun.sleep(3000);
await sam.report(ferry.id, "playing", 4000);
await Bun.sleep(3000);
await sam.report(ferry.id, "stopped", 7000);
await eventually(async () => {
  const play = (await sam.listens()).find((l) => l.feeds.includes("navidrome-live"));
  assert.ok(Math.abs(play.playedMs - 7000) <= 1500, `measured ${play.playedMs} ms`);
}, 90);
step("a measured play leaves the pause out");

// A player that reports every 2.6 seconds must not lose a part of each step.
const left = songs.find((s) => s.title === "What's Left?");
await sam.report(left.id, "playing", 0);
const began = Date.now();
for (let n = 1; n <= 6; n++) {
  await Bun.sleep(began + n * 2600 - Date.now());
  await sam.report(left.id, "playing", Date.now() - began);
}
await sam.report(left.id, "stopped", Date.now() - began);
const reallyPlayed = Date.now() - began;
await eventually(async () => {
  const play = (await sam.listens()).find((l) => l.title === "What's Left?" && l.feeds.includes("navidrome-live"));
  assert.ok(Math.abs(play.playedMs - reallyPlayed) <= 1200, `measured ${play.playedMs} ms of ${reallyPlayed}`);
}, 90);
step("frequent reports add up to the time that passed");
const known = (await sam.listens()).length;

await $`docker stop -t 2 ${values.name}-backspin-1`.quiet();
await sam.report(tide.id, "playing", 0);
await Bun.sleep(2000);
await sam.report(tide.id, "stopped", 2000);
await sam.scrobble(tide.id, now() - 40 * day);
await $`docker start ${values.name}-backspin-1`.quiet();
await eventually(async () => assert.equal((await sam.listens()).length, known + 2));
step("plays made while backspin was down arrive afterwards, and so do old offline ones");

// Older players announce a track and scrobble it, and never say where they are.
const intro = songs.find((s) => s.title === "Intro" && s.duration < 45);
await sam.subsonic("scrobble", { id: intro.id, submission: "false" });
await Bun.sleep(42_000);
await sam.scrobble(intro.id, now() - 42_000);
await Bun.sleep(70_000); // Navidrome gives up on the session, and the next sync runs.
await eventually(async () => {
  const plays = (await sam.listens()).filter((l) => l.title === "Intro");
  assert.deepEqual(plays.map((l) => l.counted), [true]);
});
step("a full play from an older player counts once");

// The first alex signs in, is renamed, and someone new takes the name and plays.
await alex.signIn();
await eventually(async () => assert.deepEqual((await alex.listens()).map((l) => l.title), ["Ferry Song"]));
const admin = { "X-ND-Authorization": `Bearer ${(await json(`${navidrome}/auth/login`, { body: { username: "sam", password: "sam-demo" } })).body.token}` };
const { id } = (await json(`${navidrome}/api/user`, { headers: admin })).body.find((u: any) => u.userName === "alex");
await json(`${navidrome}/api/user/${id}`, { method: "PUT", headers: admin, body: { id, userName: "alexa", name: "alexa", isAdmin: false } });
await json(`${navidrome}/api/user`, { headers: admin, body: { userName: "alex", name: "alex", password: "new-demo", isAdmin: false } });
const next = new Listener("alex", "new-demo");
await next.scrobble(tide.id, now() - 3 * day);
await Bun.sleep(21_000); // Navidrome allows five sign-ins per 20 seconds.
await next.signIn();
await eventually(async () => assert.deepEqual((await next.listens()).map((l) => l.title), ["Slow Tide"]));
assert.deepEqual((await alex.listens()).map((l) => l.title), ["Ferry Song"]);
step("a username passed to someone else keeps both histories apart");

// backspin's database is lost. Navidrome still has everything that was scrobbled.
const scrobbled = (await sam.listens()).filter((l) => l.feeds.includes("navidrome-history")).length;
await $`docker stop -t 5 ${values.name}-backspin-1`.quiet();
await $`docker run --rm -v ${values.name}_backspin:/data alpine sh -c "rm -f /data/backspin.db*"`.quiet();
await $`docker start ${values.name}-backspin-1`.quiet();
await eventually(async () => void (await fetch(`${backspin}/api/health`)));
await Bun.sleep(21_000);
await sam.signIn();
await eventually(async () => assert.equal((await sam.listens()).filter((l) => l.feeds.includes("navidrome-history")).length, scrobbled), 260);
step(`history returns from Navidrome after backspin's database is replaced (${scrobbled} listens)`);
