#!/usr/bin/env bun
// Drives the web page of a running dev stack in headless Chromium. Run dev/smoke.ts first.
//   bun server/e2e/ui.ts [--port 14680] [--browser /usr/bin/chromium] [--shots DIR]
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Page } from "playwright-core";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { port: { type: "string", default: "14680" }, browser: { type: "string", default: "/usr/bin/chromium" }, shots: { type: "string" } },
});
const port = Number(values.port);
const browser = await chromium.launch({ executablePath: values.browser });
const context = await browser.newContext({ viewport: { width: 1100, height: 850 } });
const page = await context.newPage();
page.setDefaultTimeout(45_000); // A busy disk can hold up a sign-in for a while.
const problems: string[] = [];
page.on("pageerror", (e) => problems.push(e.message));
page.on("console", (m) => {
  // The browser logs every refused request. Refusals are expected below.
  if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) problems.push(m.text());
});
page.on("dialog", (d) => d.accept());

if (values.shots) mkdirSync(values.shots, { recursive: true });
const shot = async (p: Page, name: string) => {
  if (values.shots) await p.screenshot({ path: join(values.shots, `${name}.png`), fullPage: true });
};
const step = (name: string) => console.log(`ok  ${name}`);
const see = (text: string | RegExp) => page.getByText(text).first().waitFor();
const openSettings = () => page.getByRole("button", { name: "Accounts and imports" }).click();

try {
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.getByRole("heading", { name: "Sign in" }).waitFor();
  await shot(page, "sign-in");
  await page.getByLabel("Navidrome username").fill("sam");
  await page.getByLabel("Password").fill("wrong");
  const button = page.getByRole("button", { name: "Sign in", exact: true });
  await button.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("alert").filter({ hasText: "Wrong username or password" }).waitFor();
  assert.equal(await button.evaluate((b) => b === document.activeElement), true);
  assert.equal(await page.getByLabel("Navidrome username").inputValue(), "sam");
  step("a wrong password is explained and the username is kept");

  await page.getByLabel("Password").fill("sam-demo");
  await page.getByLabel("Password").press("Enter");
  // dev/smoke.ts put ten plays on 1 June 2026.
  await page.getByRole("button", { name: "All time" }).click();
  await see(/You played 10 different tracks by 4 artists, for 14 minutes/);
  await page.locator(".record .label-text", { hasText: "10" }).waitFor();
  const address = page.url();
  assert.match(address, /from=2026-06-01/);
  await page.reload();
  await see(/You played 10 different tracks/);
  assert.equal(page.url(), address);
  await shot(page, "home");
  step("sign-in works, and the chosen period survives a reload");

  const disc = page.locator(".record svg");
  const box = (await disc.boundingBox())!;
  // Two thirds of the way out, just past noon, where nothing may have played, still answers.
  await page.mouse.move(box.x + box.width / 2 - 8, box.y + box.height * 0.85);
  await page.locator(".tip").waitFor();
  assert.match((await page.locator(".tip").textContent())!, /12:00 to 13:00/);
  await page.mouse.move(5, 5);
  await page.locator(".tip").waitFor({ state: "detached" });
  await disc.focus();
  await page.keyboard.press("ArrowRight");
  const first = await page.locator(".tip").textContent();
  await page.keyboard.press("ArrowRight");
  assert.notEqual(await page.locator(".tip").textContent(), first);
  await page.keyboard.press("Escape");
  await page.getByText("How to read this, and the numbers").focus();
  await page.keyboard.press("Enter");
  await page.getByRole("region", { name: "Listens by time" }).waitFor();
  await page.getByLabel("From", { exact: true }).fill("2020-01-01");
  await page.getByLabel("To", { exact: true }).fill("2020-01-31");
  await see("No listens in January 1 – 31, 2020");
  await see("Your known history begins on June 1, 2026");
  await page.getByLabel("To", { exact: true }).fill("2019-01-31");
  await page.getByRole("alert").filter({ hasText: "The first day comes after the last" }).waitFor();
  step("the record answers to pointer and keyboard, and empty or impossible periods are explained");
  await openSettings();
  await see("10 listens since");

  await page.getByRole("button", { name: "Disconnect Jellyfin" }).click();
  await page.getByRole("heading", { name: "Connect Jellyfin" }).waitFor();
  await page.getByRole("button", { name: "Use Quick Connect" }).click();
  const code = (await page.locator(".code").textContent())!.trim();
  await shot(page, "quick-connect");
  const jellyfin = `http://127.0.0.1:${port + 2}`;
  const client = 'MediaBrowser Client="ui", Device="ui", DeviceId="ui", Version="1"';
  const { AccessToken } = (await (await fetch(`${jellyfin}/Users/AuthenticateByName`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: client },
    body: JSON.stringify({ Username: "sam", Pw: "sam-demo" }),
  })).json()) as any;
  const approved = await fetch(`${jellyfin}/QuickConnect/Authorize?code=${code}`, {
    method: "POST", headers: { Authorization: `${client}, Token="${AccessToken}"` },
  });
  assert.equal(approved.status, 200);
  await page.getByRole("button", { name: "Disconnect Jellyfin" }).waitFor();
  await see("10 listens since");
  step("an account can be disconnected and reconnected with Quick Connect");

  // Hold back the page's own refreshes, and let their answers arrive in the order we choose.
  const held: { release: (listens: number, viewer?: number) => Promise<void>; fail: () => Promise<void> }[] = [];
  await page.route("**/api/me", async (route) => {
    const answer = await (await route.fetch()).json();
    held.push({
      release: (listens, viewer = answer.viewer) => route.fulfill({ json: { ...answer, viewer, history: { ...answer.history, listens } } }),
      fail: () => route.abort(),
    });
  });
  const refresh = async (count: number) => {
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    while (held.length < count) await Bun.sleep(20);
  };
  await refresh(1);
  await refresh(2);
  await held[0]!.release(11);
  await see("11 listens since");
  await held[1]!.release(12);
  await see("12 listens since");
  await refresh(3);
  await refresh(4);
  await held[3]!.release(14);
  await see("14 listens since");
  await held[2]!.release(13);
  await Bun.sleep(300);
  await see("14 listens since");
  step("overlapping refreshes never show an older answer over a newer one");

  await refresh(5);
  await refresh(6);
  await held[5]!.fail();
  await see("so this may be out of date");
  await held[4]!.release(12);
  await Bun.sleep(300);
  await see("so this may be out of date");
  await refresh(7);
  await held[6]!.release(14, 999_999);
  await see("Someone else has signed in with this browser");
  await see("14 listens since");
  step("an older answer does not hide an outage, and a replaced tab says so");

  await refresh(8);
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("heading", { name: "Sign in" }).waitFor();
  await held[7]!.release(15);
  await Bun.sleep(300);
  assert.equal(await page.getByText("Your history").count(), 0);
  await page.unroute("**/api/me");
  step("an answer arriving after signing out is not shown");

  await page.getByLabel("Navidrome username").fill("sam");
  await page.getByLabel("Password").fill("sam-demo");
  await page.getByLabel("Password").press("Enter");
  await openSettings();
  await see("10 listens since");
  await page.route("**/api/**", (route) => route.abort());
  await page.getByRole("button", { name: "Disconnect Jellyfin" }).click();
  await page.getByRole("alert").filter({ hasText: "backspin cannot be reached" }).waitFor();
  await page.unroute("**/api/**");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByRole("alert").waitFor({ state: "detached" });
  step("an outage is explained, and the message goes once it is over");
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("heading", { name: "Sign in" }).waitFor();
  await page.reload();
  await page.getByRole("heading", { name: "Sign in" }).waitFor();
  step("signing out lasts after a reload");

  await page.setViewportSize({ width: 340, height: 700 });
  await page.emulateMedia({ colorScheme: "dark" });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await shot(page, "phone-dark");
  step("fits a narrow phone");
  assert.deepEqual(problems, []);
  step("no script errors");
} catch (error) {
  await shot(page, "failure");
  throw error;
} finally {
  await browser.close();
}
