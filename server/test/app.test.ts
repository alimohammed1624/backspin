import { afterAll, beforeEach, expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import { openDatabase } from "../src/db.ts";

const navidromeUsers: Record<string, { id: string; password: string }> = {};
const upstream = Bun.serve({
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/auth/login") {
      const { username, password } = (await request.json()) as any;
      const user = navidromeUsers[username];
      return user?.password === password ? Response.json({ id: user!.id, username }) : new Response("{}", { status: 401 });
    }
    if (path === "/Users/AuthenticateByName") {
      const { Username, Pw } = (await request.json()) as any;
      return Pw === "jelly" ? Response.json({ User: { Id: `j-${Username}`, Name: Username }, AccessToken: "t" }) : new Response("", { status: 401 });
    }
    return Response.json(false);
  },
});
afterAll(() => upstream.stop(true));

const url = upstream.url.origin;
const tokens = { navidrome: "n".repeat(24), jellyfin: "j".repeat(24) };
let handle: ReturnType<typeof createApp>;
beforeEach(() => {
  for (const name of Object.keys(navidromeUsers)) delete navidromeUsers[name];
  navidromeUsers.sam = { id: "n1", password: "pw" };
  handle = createApp(
    { port: 0, dataDir: "", webDir: "/nonexistent", secureCookies: false,
      servers: { navidrome: { url, token: tokens.navidrome }, jellyfin: { url, token: tokens.jellyfin } } },
    openDatabase(":memory:"),
  );
});

async function call(path: string, { body, cookie, headers = {} }: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) {
  const response = await handle(new Request(`http://x/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: response.status, body: (await response.json()) as any, cookie: response.headers.get("Set-Cookie")?.split(";")[0] ?? "" };
}
const login = async (server: string, username: string, password: string) =>
  (await call("login", { body: { server, username, password } })).cookie;
const users = (list: Record<string, string>) =>
  call("plugin/users", { body: { users: Object.entries(list).map(([name, key]) => ({ name, key })) }, headers: { Authorization: `Bearer ${tokens.navidrome}` } });
const titles = async (cookie: string) => (await call("listens", { cookie })).body.listens.map((l: any) => l.title);
const send = (server: keyof typeof tokens, plays: unknown[]) =>
  call("plugin/plays", { body: { plays }, headers: { Authorization: `Bearer ${tokens[server]}` } });

const T = Date.UTC(2026, 5, 1);
const item = { id: "s1", title: "Song", artist: "Band", album: "Album", durationMs: 200_000, path: "Band/Album/1.flac" };
const live = (over: object = {}) => ({ feed: "live", id: "p1", user: { key: "k-sam" }, item, startedAt: T, playedMs: 200_000, ...over });
const jellyfin = (over: object = {}) => ({
  feed: "live", id: "jp1", user: { id: "j-sam", name: "sam" },
  item: { ...item, id: "x9", path: "/music/Band/Album/1.flac" }, startedAt: T + 1000, playedMs: 150_000, ...over,
});

test("plays sent before the first sign-in belong to that user, and repeats change nothing", async () => {
  expect((await send("navidrome", [live()])).body).toEqual({ added: 1, known: 0, rejected: [] });
  expect((await send("navidrome", [live()])).body).toEqual({ added: 0, known: 1, rejected: [] });
  await users({ sam: "k-sam" });
  const cookie = await login("navidrome", "sam", "pw");
  expect((await call("me", { cookie })).body.history.listens).toBe(1);
});

test("signing in before the plugin runs connects its plays later", async () => {
  const cookie = await login("navidrome", "sam", "pw");
  expect((await call("me", { cookie })).body.accounts).toEqual([{ server: "navidrome", username: "sam", current: true, waiting: true }]);
  await send("navidrome", [live()]);
  await users({ sam: "k-sam" });
  const { body } = await call("me", { cookie });
  expect([body.history.listens, body.accounts[0].waiting]).toEqual([1, false]);
});

test("one bad play does not block the others", async () => {
  const { body } = await send("navidrome", [live(), { feed: "live" }, live({ id: "p2", startedAt: "soon" }), live({ id: "p3", startedAt: T + 1e6 })]);
  expect(body.added).toBe(2);
  expect(body.rejected.map((r: any) => r.index)).toEqual([1, 2]);
});

test("linking merges the same play once, and unlinking restores both histories", async () => {
  await users({ sam: "k-sam" });
  await send("navidrome", [live()]);
  await send("jellyfin", [jellyfin()]);
  const cookie = await login("navidrome", "sam", "pw");
  const linked = await call("link", { cookie, body: { server: "jellyfin", username: "sam", password: "jelly" } });
  expect(linked.body.accounts).toHaveLength(2);
  expect(linked.body.history.listens).toBe(1);
  expect((await call("listens", { cookie })).body.listens[0].feeds).toEqual(["jellyfin-live", "navidrome-live"]);

  expect((await call("unlink", { cookie, body: { server: "jellyfin" } })).body.history.listens).toBe(1);
  const other = await login("jellyfin", "sam", "jelly");
  expect((await call("listens", { cookie: other })).body.listens[0].feeds).toEqual(["jellyfin-live"]);
});

test("signing in as someone else never links accounts", async () => {
  await users({ sam: "k-sam" });
  await send("navidrome", [live()]);
  const cookie = await login("navidrome", "sam", "pw");
  const other = await call("login", { cookie, body: { server: "jellyfin", username: "guest", password: "jelly" } });
  expect(other.body.accounts).toHaveLength(1);
  expect(other.body.history.listens).toBe(0);
  expect((await call("me", { cookie })).status).toBe(401);
});

test("a person cannot hold two accounts on one server", async () => {
  navidromeUsers.alex = { id: "n2", password: "pw" };
  const sam = await login("navidrome", "sam", "pw");
  const alex = await login("navidrome", "alex", "pw");
  const body = { server: "jellyfin", username: "sam", password: "jelly" };
  expect((await call("link", { cookie: sam, body })).status).toBe(200);
  expect((await call("link", { cookie: alex, body })).status).toBe(409);
});

test("names passing between Navidrome users never carry history with them", async () => {
  const song = (id: string, key: string, title: string) => live({ id, user: { key }, item: { ...item, id, title }, startedAt: T + Number(id) * 1e7 });
  await send("navidrome", [song("1", "k1", "First Sam")]);
  await users({ sam: "k1" });
  const first = await login("navidrome", "sam", "pw");
  // Sam is renamed, and someone else becomes sam and plays before signing in.
  navidromeUsers.samira = { id: "n1", password: "pw" };
  navidromeUsers.sam = { id: "n9", password: "pw" };
  await users({ samira: "k1", sam: "k2" });
  await send("navidrome", [song("2", "k2", "Second Sam"), song("3", "k1", "First Sam Again")]);
  expect(await titles(first)).toEqual(["First Sam Again", "First Sam"]);
  expect((await call("me", { cookie: first })).body.accounts[0].username).toBe("samira");
  expect(await titles(await login("navidrome", "sam", "pw"))).toEqual(["Second Sam"]);
});

test("a name reused before its first owner ever signed in stays separate", async () => {
  await send("navidrome", [live()]);
  await users({ sam: "k-sam" });
  await users({ samira: "k-sam", sam: "k2" });
  expect(await titles(await login("navidrome", "sam", "pw"))).toEqual([]);
  navidromeUsers.samira = { id: "n1", password: "pw" };
  navidromeUsers.sam = { id: "n9", password: "pw" };
  expect((await send("navidrome", [live({ user: { name: "sam" } })])).body.rejected).toHaveLength(1);
});

test("a disconnected account's own sessions follow it, and new plays stay private", async () => {
  await send("navidrome", [live()]);
  await users({ sam: "k-sam" });
  const main = await login("navidrome", "sam", "pw");
  await call("link", { cookie: main, body: { server: "jellyfin", username: "sam", password: "jelly" } });
  const other = await login("jellyfin", "sam", "jelly");
  expect(await titles(other)).toEqual(["Song"]);
  expect((await call("unlink", { cookie: main, body: { server: "navidrome" } })).status).toBe(409);
  await call("unlink", { cookie: main, body: { server: "jellyfin" } });
  await send("navidrome", [live({ id: "p2", startedAt: T + 1e7 })]);
  expect(await titles(other)).toEqual([]);
  expect(await titles(main)).toHaveLength(2);
});

test("a Jellyfin ID is the same user and track with or without dashes", async () => {
  const [plain, dashed] = ["3c420392774e42adaf4365ec0e4ff01e", "3C420392-774E-42AD-AF43-65EC0E4FF01E"];
  await send("jellyfin", [jellyfin({ user: { id: dashed }, item: { ...item, id: dashed } }),
    jellyfin({ id: "jp2", startedAt: T + 1e7, user: { id: plain }, item: { ...item, id: plain } })]);
  expect((await send("jellyfin", [jellyfin({ user: { id: plain }, item: { ...item, id: plain } })])).body.known).toBe(1);
});

test("the newest description wins, whatever order plays arrive in", async () => {
  const old = live({ item: { ...item, title: "Sogn", mbid: "11111111-1111-4111-8111-111111111111" } });
  const fixed = live({ id: "p2", startedAt: T + 1e7 });
  await users({ sam: "k-sam" });
  for (const order of [[old, fixed, old], [fixed, old]]) {
    for (const play of order) await send("navidrome", [play]);
    const cookie = await login("navidrome", "sam", "pw");
    expect(await titles(cookie)).toEqual(["Song", "Song"]);
  }
});

test("a track length learnt from someone else's play updates earlier plays", async () => {
  await users({ sam: "k-sam" });
  await send("navidrome", [live({ playedMs: 20_000, item: { ...item, durationMs: null } })]);
  const cookie = await login("navidrome", "sam", "pw");
  expect((await call("me", { cookie })).body.history.listens).toBe(0);
  await send("navidrome", [live({ id: "p2", user: { key: "k-alex" }, startedAt: T + 1e7, item: { ...item, durationMs: 40_000 } })]);
  expect((await call("me", { cookie })).body.history.listens).toBe(1);
});

test("impossible times are refused", async () => {
  const { body } = await send("navidrome", [
    live({ startedAt: undefined, endedAt: T, playedMs: 1e15 }), live({ playedMs: 1e300 }), live({ endedAt: T - 1 }), live({ id: "\ud800" }),
  ]);
  expect(body.rejected).toHaveLength(4);
});

test("access is refused without the right credentials", async () => {
  expect((await call("me")).status).toBe(401);
  expect((await call("listens")).status).toBe(401);
  expect((await call("plugin/plays", { body: { plays: [] } })).status).toBe(401);
  expect((await call("login", { body: { server: "navidrome", username: "sam", password: "no" } })).status).toBe(401);
  expect((await call("logout", { body: {}, headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
  for (let i = 0; i < 10; i++) await call("login", { body: { server: "navidrome", username: "sam", password: "no" } });
  expect((await call("login", { body: { server: "navidrome", username: "SAM", password: "pw" } })).status).toBe(429);
  // Another caller is not locked out by someone guessing.
  const elsewhere = new Request("http://x/api/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ server: "navidrome", username: "sam", password: "pw" }) });
  expect((await handle(elsewhere, "10.0.0.2")).status).toBe(200);
});
