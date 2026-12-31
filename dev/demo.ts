#!/usr/bin/env bun
// Shows the web page with two years of made-up listening, without any music server.
//   bun dev/demo.ts [--port 4690] [--shots DIR]   (build the page first: cd server && bun run build:web)
// With --shots it saves screenshots and exits. Otherwise it prints an address that signs you in.
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createApp } from "../server/src/app.ts";
import { openDatabase } from "../server/src/db.ts";
import { ingest } from "../server/src/ingest.ts";

const { values } = parseArgs({ args: Bun.argv.slice(2), options: { port: { type: "string", default: "4690" }, shots: { type: "string" } } });
const db = openDatabase(":memory:");
let state = 7;
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const artists = [
  ["Paper Lanterns", "Harbour Lights", ["Slow Tide", "Ferry Song", "Salt on the Window", "Low Water"]],
  ["Björk Ásdís", "Norður", ["Snjór", "Heim", "Langt Í Burtu"]],
  ["夜のラジオ", "東京", ["がんばれ", "終電", "雨の日"]],
  ["Tyler & The Keys", "Greatest Hits", ["Night Bus", "What's Left?", "Corner Shop", "Two Left Feet"]],
  ["Marguerite Oyelaran-Whitcombe", "The Long Room at the End of the Hall", ["An Unreasonably Long Song Title That Keeps Going", "Hall", "Lamp"]],
  ["Copper Wire", "Static", ["Hum", "Fuse", "Earth"]],
  ["Ines Prado", "Mediodía", ["Patio", "Siesta", "Azulejo"]],
  ["The Understudies", "Second Night", ["Cue", "Curtain", "Understudy"]],
  ["Gravel Choir", "Quarry", ["Dust", "Hymn for a Digger"]],
  ["Oda Lindqvist", "Småland", ["Skog", "Sjö", "Tjärn"]],
] as const;
const day = 86_400_000;
const today = Math.floor(Date.now() / day) * day;
const plays: unknown[] = [];
for (let d = 730; d >= 0; d--) {
  const date = new Date(today - d * day);
  const month = date.getUTCMonth();
  const weekend = [0, 6].includes(date.getUTCDay());
  const favourite = Math.floor((730 - d) / 95) % 6;
  for (let hour = 0; hour < 24; hour++) {
    const usual = weekend ? [10, 11, 14, 15, 16, 21, 22, 23].includes(hour) : [7, 8, 17, 18, 21, 22].includes(hour);
    const songs = Math.floor(random() * (usual ? 5 : random() < 0.06 ? 3 : 0) * (month === 7 ? 1.4 : 0.8));
    for (let n = 0; n < songs; n++) {
      const pool = d < 300 ? 10 : 8;
      const [artist, album, titles] = artists[random() < 0.38 ? favourite : Math.floor(random() * pool)]!;
      const title = d < 60 && d > 55 ? "Night Bus" : titles[Math.floor(random() * titles.length)]!;
      const start = today - d * day + hour * 3_600_000 + n * 240_000;
      const seconds = random() < 0.07 ? 12 : 150 + Math.floor(random() * 90);
      if (start + seconds * 1000 < Date.now()) {
        plays.push({
          feed: "live", id: `p${plays.length}`, user: { key: "demo" }, startedAt: start, endedAt: start + seconds * 1000, playedMs: seconds * 1000,
          item: { id: `${artist}/${title}`, title, artist, album, durationMs: 240_000 },
        });
      }
    }
  }
}
for (let i = 0; i < plays.length; i += 1000) ingest(db, "navidrome", { plays: plays.slice(i, i + 1000) });
db.run("UPDATE accounts SET user_id = 'demo', username = 'demo'");
const token = "demo-session";
db.query("INSERT INTO sessions VALUES (?, 1, ?)").run(createHash("sha256").update(token).digest("hex"), Date.now() + day);

const handle = createApp({
  port: 0, dataDir: "", webDir: join(import.meta.dir, "../server/dist/web"), secureCookies: false, behindProxy: false,
  servers: { navidrome: { url: "http://127.0.0.1:9", token: "x".repeat(24) } },
}, db);
const server = Bun.serve({
  hostname: "127.0.0.1", port: Number(values.port),
  fetch: (request) => (new URL(request.url).pathname === "/demo"
    ? new Response(null, { status: 302, headers: { Location: "/", "Set-Cookie": `backspin_session=${token}; Path=/; HttpOnly; SameSite=Lax` } })
    : handle(request)),
});
const base = `http://127.0.0.1:${server.port}`;
if (!values.shots) console.log(`${plays.length} made-up plays. Open ${base}/demo`);
else {
  mkdirSync(values.shots, { recursive: true });
  const { chromium } = await import("../server/node_modules/playwright-core/index.mjs");
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  const problems: string[] = [];
  const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
  for (const [name, width, scheme, from] of [
    ["year", 1280, "light", 364], ["year-dark", 1280, "dark", 364], ["week", 1280, "light", 6], ["all", 1280, "light", 730], ["phone", 360, "light", 364],
  ] as const) {
    const page = await (await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme })).newPage();
    page.on("pageerror", (e: Error) => problems.push(`${name}: ${e.message}`));
    page.on("console", (m: any) => m.type() === "error" && problems.push(`${name}: ${m.text()}`));
    await page.goto(`${base}/demo`);
    await page.goto(`${base}/?from=${iso(today - from * day)}&to=${iso(today)}`);
    await page.locator(".record").waitFor();
    await Bun.sleep(1300);
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) problems.push(`${name}: wider than the screen`);
    await page.screenshot({ path: join(values.shots, `${name}.png`), fullPage: true });
  }
  await browser.close();
  await server.stop(true);
  console.log(problems.length ? problems.join("\n") : "no problems");
  process.exit(problems.length ? 1 : 0);
}
