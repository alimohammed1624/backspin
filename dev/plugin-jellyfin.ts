#!/usr/bin/env bun
// Plays music through the real Jellyfin and checks what the real plugin sent.
// Needs a fresh `bun dev/stack.ts up --plugins`. Usage: bun dev/plugin-jellyfin.ts [--name backspin-dev] [--port 14680]
import { $ } from "bun";
import assert from "node:assert/strict";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { name: { type: "string", default: "backspin-dev" }, port: { type: "string", default: "14680" } },
});
const port = Number(values.port);
const [backspin, jellyfin] = [0, 2].map((n) => `http://127.0.0.1:${port + n}`);
const step = (name: string) => console.log(`ok  ${name}`);
let authorization = 'MediaBrowser Client="TestPlayer", Device="Phone", DeviceId="plugin-test", Version="1"';

async function send(url: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${url} gave ${response.status}: ${text.slice(0, 200)}`);
  return { body: text ? JSON.parse(text) : null, cookie: response.headers.get("Set-Cookie")?.split(";")[0] ?? "" };
}
async function eventually(check: () => Promise<void>, seconds = 120) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > end) throw error;
      await Bun.sleep(500);
    }
  }
}

const { AccessToken } = (await send(`${jellyfin}/Users/AuthenticateByName`, { Username: "sam", Pw: "sam-demo" }, { Authorization: authorization })).body;
authorization += `, Token="${AccessToken}"`;
const items = (await send(`${jellyfin}/Items?Recursive=true&IncludeItemTypes=Audio`, undefined, { Authorization: authorization })).body.Items as any[];
const { cookie } = await send(`${backspin}/api/login`, { server: "jellyfin", username: "sam", password: "sam-demo" });
const listens = async (): Promise<any[]> => (await send(`${backspin}/api/listens?limit=1000`, undefined, { Cookie: cookie })).body.listens;
const report = (item: any, path: string, seconds: number, paused = false) =>
  send(`${jellyfin}/Sessions/Playing${path}`, {
    ItemId: item.Id, MediaSourceId: item.Id, PlaySessionId: `s-${item.Id}`, PositionTicks: seconds * 1e7, IsPaused: paused, CanSeek: true, PlayMethod: "DirectPlay",
  }, { Authorization: authorization });
/** A restarted Jellyfin answers some requests before it is ready for others. */
const ready = () => eventually(async () => void (await send(`${jellyfin}/Items?Recursive=true&IncludeItemTypes=Audio&Limit=1`, undefined, { Authorization: authorization })), 240);
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1000, `measured ${actual} ms, expected about ${expected}`);
const find = async (title: string) => (await listens()).filter((l) => l.title === title);
const [tide, bus, snow, left] = ["Slow Tide", "Night Bus feat. Paper Lanterns", "Snjór", "What's Left?"].map((t) => items.find((i) => i.Name === t));
const before = (await listens()).length;

await report(tide, "", 0);
await Bun.sleep(3000);
await report(tide, "/Progress", 3, true);
await Bun.sleep(3000);
await report(tide, "/Progress", 3, false);
await Bun.sleep(2000);
await report(tide, "/Stopped", 5);
await eventually(async () => near((await find(tide.Name))[0]?.playedMs, 5000));
step("a measured play leaves the pause out");

await report(bus, "", 0);
await Bun.sleep(3000);
await report(snow, "", 0); // The next track starts without a stop for this one.
await Bun.sleep(2000);
await report(snow, "/Stopped", 0);
await eventually(async () => {
  near((await find(bus.Name))[0]?.playedMs, 3000);
  near((await find(snow.Name))[0]?.playedMs, 2000);
});
step("a missing stop, or a stop at position 0, still gives the right time");

await $`docker stop -t 2 ${values.name}-backspin-1`.quiet();
await report(left, "", 0);
await Bun.sleep(2000);
await report(left, "/Stopped", 2);
await report(left, "", 0);
await $`docker restart -t 8 ${values.name}-jellyfin-1`.quiet();
await $`docker start ${values.name}-backspin-1`.quiet();
await eventually(async () => assert.equal((await find(left.Name)).length, 2));
await ready();
step("plays survive an outage and a Jellyfin restart, including one that was still playing");

// Two starts of one track with nothing in between, as some players send for a repeat.
const again = (session: string, path: string, seconds: number) =>
  send(`${jellyfin}/Sessions/Playing${path}`, {
    ItemId: hum.Id, MediaSourceId: hum.Id, PlaySessionId: session, PositionTicks: seconds * 1e7, CanSeek: true, PlayMethod: "DirectPlay",
  }, { Authorization: authorization });
const hum = items.find((i) => i.Name === "Ferry Song");
await again("first", "", 0);
await Bun.sleep(2000);
await again("second", "", 0);
await Bun.sleep(2000);
await again("second", "/Stopped", 2);
await eventually(async () => assert.equal((await find(hum.Name)).length, 2));
step("a repeat without a stop counts as two plays");

await report(tide, "", 0);
await Bun.sleep(35_000);
await $`docker kill ${values.name}-jellyfin-1`.quiet();
await $`docker start ${values.name}-jellyfin-1`.quiet();
await ready();
await eventually(async () => {
  const played = (await find(tide.Name)).map((l) => l.playedMs);
  assert.ok(played.some((ms) => ms > 20_000), `measured ${played}`);
}, 180);
step("a play cut off by a crash is not lost");

const live = items.find((i) => i.Name === "Slow Tide (Live)");
await report(live, "", 0);
await Bun.sleep(3000);
await report(live, "/Progress", 3);
await Bun.sleep(65_000); // The app was closed without a word.
await report(snow, "", 0);
await report(snow, "/Stopped", 0);
await eventually(async () => near((await find(live.Name))[0]?.playedMs, 3000));
step("an app that goes away counts only for what it played");
await eventually(async () => assert.equal((await listens()).length, before + 10));
await Bun.sleep(3000);
assert.equal((await listens()).length, before + 10);
step("nothing was sent twice");
