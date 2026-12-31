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
const send = (server: keyof typeof tokens, plays: unknown[]) =>
  call("plugin/plays", { body: { plays }, headers: { Authorization: `Bearer ${tokens[server]}` } });

const T = Date.UTC(2026, 5, 1);
const item = { id: "s1", title: "Song", artist: "Band", album: "Album", durationMs: 200_000, path: "Band/Album/1.flac" };
const live = (over: object = {}) => ({ feed: "live", id: "p1", user: { name: "sam" }, item, startedAt: T, playedMs: 200_000, ...over });
const jellyfin = (over: object = {}) => ({
  feed: "live", id: "jp1", user: { id: "j-sam", name: "sam" },
  item: { ...item, id: "x9", path: "/music/Band/Album/1.flac" }, startedAt: T + 1000, playedMs: 150_000, ...over,
});

test("plays sent before the first sign-in belong to that user, and repeats change nothing", async () => {
  expect((await send("navidrome", [live()])).body).toEqual({ added: 1, known: 0, rejected: [] });
  expect((await send("navidrome", [live()])).body).toEqual({ added: 0, known: 1, rejected: [] });
  const cookie = await login("navidrome", "sam", "pw");
  expect((await call("me", { cookie })).body.history.listens).toBe(1);
});

test("one bad play does not block the others", async () => {
  const { body } = await send("navidrome", [live(), { feed: "live" }, live({ id: "p2", startedAt: "soon" }), live({ id: "p3", startedAt: T + 1e6 })]);
  expect(body.added).toBe(2);
  expect(body.rejected.map((r: any) => r.index)).toEqual([1, 2]);
});

test("linking merges the same play once, and unlinking restores both histories", async () => {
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

test("a renamed user keeps their history, and a reused name starts fresh", async () => {
  await send("navidrome", [live()]);
  await login("navidrome", "sam", "pw");
  await send("navidrome", [live({ id: "p2", startedAt: T + 1e7, user: { name: "samira" } })]);
  navidromeUsers.samira = { id: "n1", password: "pw" };
  navidromeUsers.sam = { id: "n9", password: "pw" };
  const renamed = await login("navidrome", "samira", "pw");
  expect((await call("me", { cookie: renamed })).body.history.listens).toBe(2);
  const fresh = await login("navidrome", "sam", "pw");
  expect((await call("me", { cookie: fresh })).body.history.listens).toBe(0);
});

test("better tags arriving later regroup existing listens", async () => {
  await send("navidrome", [live({ item: { ...item, path: null, durationMs: null, title: "Track 1" } })]);
  await send("jellyfin", [jellyfin()]);
  const cookie = await login("navidrome", "sam", "pw");
  const linked = await call("link", { cookie, body: { server: "jellyfin", username: "sam", password: "jelly" } });
  expect(linked.body.history.listens).toBe(2);
  await send("navidrome", [live()]);
  expect((await call("me", { cookie })).body.history.listens).toBe(1);
});

test("access is refused without the right credentials", async () => {
  expect((await call("me")).status).toBe(401);
  expect((await call("listens")).status).toBe(401);
  expect((await call("plugin/plays", { body: { plays: [] } })).status).toBe(401);
  expect((await call("login", { body: { server: "navidrome", username: "sam", password: "no" } })).status).toBe(401);
  expect((await call("logout", { body: {}, headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
  for (let i = 0; i < 9; i++) await call("login", { body: { server: "navidrome", username: "sam", password: "no" } });
  expect((await call("login", { body: { server: "navidrome", username: "SAM", password: "pw" } })).status).toBe(429);
});
