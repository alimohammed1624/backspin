#!/usr/bin/env bun
// Uploads made-up history through the web page of a running dev stack. Run dev/smoke.ts first.
//   bun server/e2e/imports.ts [--port 14680] [--browser /usr/bin/chromium] [--shots DIR] [--reporting FILE]
// --reporting adds a real playback_reporting.db taken from the stack's own Jellyfin.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { strToU8, zipSync } from "fflate";
import { chromium } from "playwright-core";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    port: { type: "string", default: "14680" }, browser: { type: "string", default: "/usr/bin/chromium" },
    shots: { type: "string" }, reporting: { type: "string" },
  },
});
const base = `http://127.0.0.1:${values.port}`;
const work = mkdtempSync(join(tmpdir(), "backspin-imports-"));
const step = (name: string) => console.log(`ok  ${name}`);

const song = (ts: string, title: string, album: string, ms_played = 90_000) => ({
  ts, ms_played, platform: "test", ip_addr: "203.0.113.9", master_metadata_track_name: title,
  master_metadata_album_artist_name: "Paper Lanterns", master_metadata_album_album_name: album, spotify_track_uri: `spotify:track:${title}`,
});
writeFileSync(join(work, "spotify.zip"), zipSync({
  "Streaming_History_Audio_2020_0.json": strToU8(JSON.stringify([
    song("2020-05-01T10:00:00Z", "Slow Tide", "Harbour Lights (Deluxe)"), song("2020-05-01T10:05:00Z", "Slow Tide", "Harbour Lights (Deluxe)", 4000),
    song("2020-05-02T10:00:00Z", "Only On Spotify", "Elsewhere"), { ts: "2020-05-02T11:00:00Z", ms_played: 1, episode_name: "Talk" },
  ])),
}));
const login = await fetch(`http://127.0.0.1:${Number(values.port) + 2}/Users/AuthenticateByName`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: 'MediaBrowser Client="e2e", Device="e2e", DeviceId="e2e-imports", Version="1"' },
  body: JSON.stringify({ Username: "sam", Pw: "sam-demo" }),
});
const samId = ((await login.json()) as any).User.Id as string;
const db = new Database(join(work, "playback_reporting.db"));
db.run("CREATE TABLE PlaybackActivity (DateCreated DATETIME NOT NULL, UserId TEXT, ItemId TEXT, ItemType TEXT, ItemName TEXT, PlaybackMethod TEXT, ClientName TEXT, DeviceName TEXT, PlayDuration INT)");
const add = db.query("INSERT INTO PlaybackActivity VALUES (?, ?, ?, ?, ?, 'DirectPlay', 'Web', 'Laptop', 60)");
add.run("2021-07-01 12:00:20.0000000", samId, "a".repeat(32), "Audio", "Paper Lanterns - Slow Tide (Harbour Lights)");
add.run("2021-07-01 13:00:20.0000000", "b".repeat(32), "a".repeat(32), "Audio", "Paper Lanterns - Slow Tide (Harbour Lights)");
db.close();
writeFileSync(join(work, "wrong.json"), "not json");

const browser = await chromium.launch({ executablePath: values.browser });
const page = await (await browser.newContext({ timezoneId: "Europe/Berlin", viewport: { width: 1100, height: 1000 } })).newPage();
page.setDefaultTimeout(60_000); // A busy disk can hold things up for a while.
const see = (text: string) => page.getByText(text).first().waitFor();
try {
  await page.goto(base);
  await page.getByLabel("Navidrome username").fill("sam");
  await page.getByLabel("Password").fill("sam-demo");
  await page.getByLabel("Password").press("Enter");
  await page.getByRole("button", { name: "Accounts and imports" }).click();
  await see("since");

  const spotify = page.getByLabel("Spotify ZIP or JSON files");
  await spotify.setInputFiles(join(work, "wrong.json"));
  await page.getByRole("alert").filter({ hasText: "wrong.json: This is not a Spotify ZIP or JSON file" }).waitFor();
  step("a wrong file is named and explained");
  await spotify.setInputFiles(join(work, "spotify.zip"));
  await see("3 plays added");
  await see("1 podcast play left out");
  await see("since May 1, 2020");
  await spotify.setInputFiles(join(work, "spotify.zip"));
  await see("0 plays added");
  await see("3 plays were already here");
  step("Spotify history is added once and the page updates");

  assert.equal(await page.getByLabel("Timezone of the Jellyfin server").inputValue(), "Europe/Berlin");
  const reporting = page.getByLabel("playback_reporting.db", { exact: true });
  await reporting.setInputFiles(join(work, "playback_reporting.db"));
  await see("1 play added");
  await see("1 play by other people left out");
  step("Playback Reporting adds only the viewer's own plays");
  if (values.reporting) {
    await reporting.setInputFiles(values.reporting);
    await page.getByRole("status").filter({ hasText: /[1-9]\d* plays? (added|was already here|were already here)/ }).nth(1).waitFor();
    step("a file written by the real plugin is accepted");
  }
  if (values.shots) {
    mkdirSync(values.shots, { recursive: true });
    await page.screenshot({ path: join(values.shots, "imports.png"), fullPage: true });
  }

  const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  const old = (await (await fetch(`${base}/api/listens?to=${Date.UTC(2022, 0, 1)}`, { headers: { Cookie: cookie } })).json()) as any;
  const tide = old.listens.filter((l: any) => l.title === "Slow Tide");
  assert.equal(tide.length, 3);
  assert.equal(new Set(tide.map((l: any) => l.trackId)).size, 1);
  assert.equal(tide.find((l: any) => l.feeds[0] === "jellyfin-reporting").startedAt, Date.UTC(2021, 6, 1, 10));
  step("imported plays join the same song in the library, at the right time");

  // Someone else signs in while files are still being sent. None of them may end up with that person.
  for (const n of [1, 2]) {
    writeFileSync(join(work, `private-${n}.json`), JSON.stringify([song(`2019-0${n}-01T10:00:00Z`, `Private ${n}`, "Mine")]));
  }
  let release = () => {};
  const waiting = new Promise<void>((resolve) => void (release = resolve));
  let sent = 0;
  await page.route("**/api/import/**", async (route) => {
    sent++;
    if (sent === 1) await waiting;
    await route.continue();
  });
  await spotify.setInputFiles([1, 2].map((n) => join(work, `private-${n}.json`)));
  while (!sent) await Bun.sleep(20);
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByLabel("Navidrome username").fill("alex");
  await page.getByLabel("Password").fill("alex-demo");
  await page.getByLabel("Password").press("Enter");
  await page.getByText("Navidrome: alex").or(page.getByRole("button", { name: "Accounts and imports" })).first().waitFor();
  release();
  await Bun.sleep(2000);
  const alex = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  assert.deepEqual(((await (await fetch(`${base}/api/listens`, { headers: { Cookie: alex } })).json()) as any).listens, []);
  step("an upload never continues into someone else's history");
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
}
