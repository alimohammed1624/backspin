#!/usr/bin/env bun
// Moves a queue between a Navidrome app and the real Jellyfin web player, through the page.
// Needs a fresh `bun dev/stack.ts up --plugins`. Usage: bun dev/continue.ts [--port 14680] [--shots DIR]
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "../server/node_modules/playwright-core/index.mjs";

const { values } = parseArgs({ args: Bun.argv.slice(2), options: { port: { type: "string", default: "14680" }, shots: { type: "string" } } });
const port = Number(values.port);
const [backspin, navidrome, jellyfin] = [0, 1, 2].map((n) => `http://127.0.0.1:${port + n}`);
const step = (name: string) => console.log(`ok  ${name}`);
async function eventually<T>(check: () => Promise<T>, seconds = 150): Promise<T> {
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
const subsonic = async (method: string, params: [string, string][] = []) => {
  const query = new URLSearchParams([["u", "sam"], ["p", "sam-demo"], ["v", "1.16.1"], ["c", "Feishin"], ["f", "json"], ...params]);
  const answer = ((await (await fetch(`${navidrome}/rest/${method}?${query}`)).json()) as any)["subsonic-response"];
  assert.equal(answer.status, "ok", `${method}: ${answer.error?.message}`);
  return answer;
};
const client = 'MediaBrowser Client="watch", Device="watch", DeviceId="watch", Version="1"';
const { AccessToken } = (await (await fetch(`${jellyfin}/Users/AuthenticateByName`, {
  method: "POST", headers: { "Content-Type": "application/json", Authorization: client }, body: JSON.stringify({ Username: "sam", Pw: "sam-demo" }),
})).json()) as any;
const playing = async () => {
  const sessions = (await (await fetch(`${jellyfin}/Sessions`, { headers: { Authorization: `${client}, Token="${AccessToken}"` } })).json()) as any[];
  const session = sessions.find((s) => s.Client === "Jellyfin Web");
  return { title: session?.NowPlayingItem?.Name, seconds: (session?.PlayState?.PositionTicks ?? 0) / 1e7, paused: session?.PlayState?.IsPaused };
};

const songs = (await subsonic("search3", [["query", ""], ["songCount", "50"]])).searchResult3.song as any[];
const id = (title: string) => songs.find((s) => s.title === title).id;
await subsonic("scrobble", [["id", id("Snjór")], ["submission", "true"]]);
const queue = ["Slow Tide", "What's Left?", "がんばれ"];
await subsonic("savePlayQueueByIndex", [...queue.map((t) => ["id", id(t)] as [string, string]), ["currentIndex", "1"], ["position", "30000"]]);

const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--autoplay-policy=no-user-gesture-required"] });
const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
context.setDefaultTimeout(60_000);
const shot = async (page: any, name: string) => {
  if (!values.shots) return;
  mkdirSync(values.shots, { recursive: true });
  await page.screenshot({ path: join(values.shots, `${name}.png`), fullPage: true });
};
try {
  const player = await context.newPage();
  await player.goto(`${jellyfin}/web/`);
  await player.locator("#txtManualName").or(player.getByText("sam", { exact: true })).first().waitFor();
  if (!(await player.locator("#txtManualName").isVisible())) await player.getByText("sam", { exact: true }).first().click();
  if (await player.locator("#txtManualName").isVisible()) await player.locator("#txtManualName").fill("sam");
  await player.locator("#txtManualPassword").fill("sam-demo");
  await player.locator("#txtManualPassword").press("Enter");
  await player.getByText("My Media").first().waitFor();

  const page = await context.newPage();
  const questions: string[] = [];
  page.on("dialog", (d: any) => {
    questions.push(d.message());
    return d.accept();
  });
  await page.goto(backspin!);
  await page.getByLabel("Navidrome username").fill("sam");
  await page.getByLabel("Password").fill("sam-demo");
  await page.getByLabel("Password").press("Enter");
  await page.getByRole("button", { name: "Accounts and imports" }).click();
  await page.getByLabel("Jellyfin username").fill("sam");
  await page.getByLabel("Password").fill("sam-demo");
  await page.getByLabel("Password").press("Enter");
  await page.getByRole("button", { name: "Disconnect Jellyfin" }).waitFor();
  await eventually(async () => assert.equal(await page.getByText("Waiting for the Navidrome plugin").count(), 0));

  await page.getByRole("button", { name: "Continue here" }).click();
  await page.getByRole("heading", { name: "What's Left?" }).waitFor();
  await page.getByText("at 0:30, track 2 of 3").waitFor();
  await page.getByText("On Feishin, through Navidrome").waitFor();
  await shot(page, "continue");
  await page.getByRole("button", { name: /Continue on .*Jellyfin Web/ }).click();
  await page.getByText(/Moved to .*Jellyfin Web/).waitFor();
  await eventually(async () => {
    const now = await playing();
    assert.equal(now.title, "What's Left?");
    assert.ok(now.seconds >= 29 && now.seconds < 60, `at ${now.seconds} s`);
  }, 40);
  step("a queue from a Navidrome app plays on in Jellyfin's web player, at the same second");

  // Play on to the next track there, and bring it back.
  await player.bringToFront();
  await player.locator(".nowPlayingBar .nextTrackButton").click();
  await eventually(async () => assert.equal((await playing()).title, "がんばれ"), 40);
  await Bun.sleep(12_000);
  await page.bringToFront();
  await page.getByRole("button", { name: "Look again" }).click();
  await page.getByRole("heading", { name: "がんばれ" }).waitFor();
  await page.getByText(/Playing now on .*Jellyfin Web/).waitFor();
  await shot(page, "continue-back");
  const section = page.locator("section", { has: page.getByRole("heading", { name: "がんばれ" }) });
  const whole = (await section.getByText("did not share the rest").count()) === 0;
  await section.getByRole("button", { name: /through Navidrome|saved queue/ }).click();
  await page.getByText(/restore the saved queue/).waitFor();
  const back = (await subsonic("getPlayQueueByIndex")).playQueueByIndex;
  assert.equal(back.entry[back.currentIndex].title, "がんばれ");
  assert.ok(back.position >= 8000, `at ${back.position} ms`);
  assert.equal(back.entry.length, whole ? 3 : 1);
  await eventually(async () => assert.equal((await playing()).paused, true), 30);
  step(`and back again, with the web player paused (${whole ? "the whole queue" : "only the current track, as Jellyfin shared no more"})`);

  await page.getByRole("button", { name: "Put the old queue back" }).click();
  await page.getByText("has its earlier queue back").waitFor();
  const restored = (await subsonic("getPlayQueueByIndex")).playQueueByIndex;
  assert.deepEqual([restored.entry.map((e: any) => e.title), restored.currentIndex, restored.position], [queue, 1, 30_000]);
  step("the replaced queue can be put back exactly");

  // The page has seen the web player paused. Then it starts playing.
  await eventually(async () => assert.equal(await page.getByText(/Asking/).count(), 0), 30);
  await player.bringToFront();
  await player.locator(".nowPlayingBar .playPauseButton").first().click();
  await eventually(async () => assert.equal((await playing()).paused, false), 30);
  await page.bringToFront();
  questions.length = 0;
  const navidromeQueue = page.locator("section", { has: page.getByRole("heading", { name: "What's Left?" }) });
  await navidromeQueue.getByRole("button", { name: /Continue on .*Jellyfin Web/ }).click();
  await page.getByText(/Moved to .*Jellyfin Web/).waitFor();
  assert.deepEqual(questions.map((q) => /is playing. Replace/.test(q)), [true]);
  step("a device that started playing after the page looked is asked about first");

  // A queue that holds one track twice.
  const twice = ["Slow Tide", "Snjór", "Slow Tide", "Ferry Song"];
  await subsonic("savePlayQueueByIndex", [...twice.map((t) => ["id", id(t)] as [string, string]), ["currentIndex", "2"], ["position", "10000"]]);
  await page.getByRole("button", { name: "Look again" }).click();
  await page.getByText("at 0:10, track 3 of 4").waitFor();
  await page.locator("section", { has: page.getByText("at 0:10, track 3 of 4") }).getByRole("button", { name: /Continue on .*Jellyfin Web/ }).click();
  await page.getByText(/Moved to .*Jellyfin Web/).waitFor();
  await eventually(async () => {
    const now = await playing();
    assert.equal(now.title, "Slow Tide");
    assert.ok(now.seconds >= 9 && now.seconds < 60, `at ${now.seconds} s`);
  }, 40);
  step("a track that is in the queue twice continues in the right place");
} catch (error) {
  for (const [n, p] of context.pages().entries()) await shot(p, `continue-failure-${n}`);
  throw error;
} finally {
  await browser.close();
}
