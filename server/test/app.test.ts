import { afterAll, beforeEach, expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import { openDatabase } from "../src/db.ts";

const navidromeUsers: Record<string, { id: string; password: string }> = {};
/** Bookmark comments by user ID, as Navidrome keeps them through a rename. */
const bookmarks: Record<string, string[]> = {};
const upstream = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname: path, searchParams } = new URL(request.url);
    if (path.startsWith("/rest/")) {
      const answer: Record<string, unknown> = { status: "ok" };
      if (path === "/rest/getRandomSongs") answer.randomSongs = { song: [{ id: "song" }] };
      if (path === "/rest/createBookmark") (bookmarks[searchParams.get("t")!] ??= []).push(searchParams.get("comment")!.replace("backspin:", ""));
      return Response.json({ "subsonic-response": answer });
    }
    if (path === "/auth/login") {
      const { username, password } = (await request.json()) as any;
      const user = navidromeUsers[username];
      return user?.password === password ? Response.json({ id: user!.id, username, subsonicToken: user!.id, subsonicSalt: "s" }) : new Response("{}", { status: 401 });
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
const fresh = () =>
  createApp(
      { port: 0, dataDir: "", webDir: "/nonexistent", secureCookies: false, behindProxy: false,
        servers: { navidrome: { url, token: tokens.navidrome }, jellyfin: { url, token: tokens.jellyfin } } },
      openDatabase(":memory:"),
    );
beforeEach(() => {
  for (const all of [navidromeUsers, bookmarks]) for (const name of Object.keys(all)) delete all[name];
  navidromeUsers.sam = { id: "n1", password: "pw" };
  handle = fresh();
});

/** The account each session is for, which the page sends back with every change. */
const viewers = new Map<string, string>();

async function call(path: string, { body, cookie, headers = {} }: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) {
  const response = await handle(new Request(`http://x/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookie ? { Cookie: cookie, "X-Backspin-Viewer": viewers.get(cookie)! } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const result = { status: response.status, body: (await response.json()) as any, cookie: response.headers.get("Set-Cookie")?.split(";")[0] ?? "" };
  if (result.cookie && result.body.viewer) viewers.set(result.cookie, String(result.body.viewer));
  return result;
}
const login = async (server: string, username: string, password: string) =>
  (await call("login", { body: { server, username, password } })).cookie;
/** Reports users as the plugin does: name to key, with whatever markers that user holds now. */
const users = (list: Record<string, string>) =>
  call("plugin/users", {
    body: { users: Object.entries(list).map(([name, key]) => ({ name, key, markers: bookmarks[navidromeUsers[name]?.id ?? ""] ?? [] })) },
    headers: { Authorization: `Bearer ${tokens.navidrome}` },
  });
const titles = async (cookie: string) => (await call("listens", { cookie })).body.listens.map((l: any) => l.title);
const send = (server: keyof typeof tokens, plays: unknown[]) =>
  call("plugin/plays", { body: { plays }, headers: { Authorization: `Bearer ${tokens[server]}` } });

const T = Date.UTC(2026, 5, 1);
const item = { id: "s1", title: "Song", artist: "Band", album: "Album", durationMs: 200_000, path: "Band/Album/1.flac" };
/** Ends right after the played time unless told otherwise. */
const ending = (play: any) => ({ ...(typeof play.startedAt === "number" ? { endedAt: play.startedAt + Math.min(play.playedMs, 1e9) } : {}), ...play });
const live = (over: object = {}) => ending({ feed: "live", id: "p1", user: { key: "k-sam" }, item, startedAt: T, playedMs: 200_000, ...over });
const jellyfin = (over: object = {}) => ending({
  feed: "live", id: "jp1", user: { id: "j-sam", name: "sam" },
  item: { ...item, id: "x9", path: "/music/Band/Album/1.flac" }, startedAt: T + 1000, playedMs: 150_000, ...over,
});

test("plays sent before the first sign-in belong to that user, and repeats change nothing", async () => {
  expect((await send("navidrome", [live()])).body).toEqual({ added: 1, known: 0, rejected: [] });
  expect((await send("navidrome", [live()])).body).toEqual({ added: 0, known: 1, rejected: [] });
  const cookie = await login("navidrome", "sam", "pw");
  await users({ sam: "k-sam" });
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
  await send("navidrome", [live()]);
  await send("jellyfin", [jellyfin()]);
  const cookie = await login("navidrome", "sam", "pw");
  await users({ sam: "k-sam" });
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

const song = (id: string, key: string, title: string) =>
  live({ id, user: { key }, item: { ...item, id, title }, startedAt: T + Number(id) * 1e7 });
/** Sam is renamed to samira, and someone else takes the name sam. */
const passOnName = () => {
  navidromeUsers.samira = { id: "n1", password: "pw" };
  navidromeUsers.sam = { id: "n9", password: "pw" };
};

test("a name that passes to someone else never carries history, whenever the sign-ins happen", async () => {
  // Each order of: first owner signs in, second owner signs in, plugin reports. The rename can come at any point.
  for (const [firstSignsIn, reportBetween, secondBeforeReport] of [
    [true, true, true], [true, true, false], [true, false, true], [true, false, false], [false, true, true], [false, true, false], [false, false, true],
  ]) {
    for (const all of [navidromeUsers, bookmarks]) for (const name of Object.keys(all)) delete all[name];
    navidromeUsers.sam = { id: "n1", password: "pw" };
    const [k1, k2] = ["k1", "k2"];
    expect((await send("navidrome", [song("1", k1, "First")])).body.added).toBe(1);
    const early = firstSignsIn ? await login("navidrome", "sam", "pw") : null;
    if (reportBetween) await users({ sam: k1 });
    passOnName();
    expect((await send("navidrome", [song("2", k2, "Second")])).body.added).toBe(1);
    const second = secondBeforeReport ? await login("navidrome", "sam", "pw") : null;
    await users({ samira: k1, sam: k2 });
    const later = second ?? (await login("navidrome", "sam", "pw"));
    await users({ samira: k1, sam: k2 });
    expect(await titles(later)).toEqual(["Second"]);
    if (early) expect(await titles(early)).toEqual(["First"]);
    handle = fresh();
  }
});

test("both owners of a passed-on name see their own plays", async () => {
  await send("navidrome", [song("1", "k1", "First")]);
  const first = await login("navidrome", "sam", "pw");
  passOnName();
  const second = await login("navidrome", "sam", "pw");
  expect((await users({ samira: "k1", sam: "k2" })).body.done).toHaveLength(2);
  await send("navidrome", [song("2", "k2", "Second")]);
  expect([await titles(first), await titles(second)]).toEqual([["First"], ["Second"]]);
  expect((await call("me", { cookie: first })).body.accounts[0].username).toBe("samira");
});

test("a name alone, or an unknown marker, connects nothing", async () => {
  await send("navidrome", [live()]);
  const cookie = await login("navidrome", "sam", "pw");
  bookmarks.n1 = ["guess"];
  expect((await users({ sam: "k-sam" })).body).toEqual({ done: ["guess"], history: { "k-sam": 0 } });
  expect(await titles(cookie)).toEqual([]);
  expect((await send("navidrome", [live({ user: { name: "sam" } })])).body.rejected).toHaveLength(1);
});

test("a plugin that lost its keys is connected again by signing in", async () => {
  await login("navidrome", "sam", "pw");
  await users({ sam: "k-old" });
  await send("navidrome", [song("1", "k-old", "Before")]);
  bookmarks.n1 = [];
  await users({ sam: "k-new" });
  const cookie = await login("navidrome", "sam", "pw");
  await users({ sam: "k-new" });
  await send("navidrome", [song("2", "k-new", "After")]);
  expect(await titles(cookie)).toEqual(["After", "Before"]);
});

test("the plugin is told how much history arrived, so it can notice a restored database", async () => {
  await send("navidrome", [{ feed: "history", id: "1@5", user: { key: "k-sam" }, reportedAt: T, playedMs: 7e8, item }, live()]);
  expect((await users({ sam: "k-sam", alex: "k-alex" })).body.history).toEqual({ "k-sam": 1, "k-alex": 0 });
});

test("a disconnected account's own sessions follow it, and new plays stay private", async () => {
  await send("navidrome", [live()]);
  const main = await login("navidrome", "sam", "pw");
  await users({ sam: "k-sam" });
  await call("link", { cookie: main, body: { server: "jellyfin", username: "sam", password: "jelly" } });
  const other = await login("jellyfin", "sam", "jelly");
  expect(await titles(other)).toEqual(["Song"]);
  expect((await call("unlink", { cookie: main, body: { server: "navidrome" } })).status).toBe(409);
  await call("unlink", { cookie: main, body: { server: "jellyfin" } });
  await send("navidrome", [live({ id: "p2", startedAt: T + 1e7 })]);
  expect(await titles(other)).toEqual([]);
  expect(await titles(main)).toHaveLength(2);
});

test("resending a known play with another track changes nothing", async () => {
  const cookie = await login("navidrome", "sam", "pw");
  await users({ sam: "k-sam" });
  await send("navidrome", [live()]);
  const before = (await call("listens", { cookie })).body;
  await send("navidrome", [live({ item: { ...item, id: "other", durationMs: 300_000 } })]);
  expect((await call("listens", { cookie })).body).toEqual(before);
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
  for (const order of [[old, fixed, old], [fixed, old]]) {
    handle = fresh();
    bookmarks.n1 = [];
    for (const play of order) await send("navidrome", [play]);
    const cookie = await login("navidrome", "sam", "pw");
    await users({ sam: "k-sam" });
    expect(await titles(cookie)).toEqual(["Song", "Song"]);
  }
});

test("a track length learnt from someone else's play updates earlier plays", async () => {
  const cookie = await login("navidrome", "sam", "pw");
  await users({ sam: "k-sam" });
  await send("navidrome", [live({ playedMs: 20_000, item: { ...item, durationMs: null } })]);
  expect((await call("me", { cookie })).body.history.listens).toBe(0);
  await send("navidrome", [live({ id: "p2", user: { key: "k-alex" }, startedAt: T + 1e7, item: { ...item, durationMs: 40_000 } })]);
  expect((await call("me", { cookie })).body.history.listens).toBe(1);
});

test("a play without a title is kept, and seeking back counts in full", async () => {
  const cookie = await login("navidrome", "sam", "pw");
  await users({ sam: "k-sam" });
  await send("navidrome", [live({ playedMs: 260_000, item: { ...item, title: " " } })]);
  expect((await call("listens", { cookie })).body.listens.map((l: any) => [l.title, l.playedMs])).toEqual([["Unknown title", 260_000]]);
});

test("a bad track length never costs the play", async () => {
  const lengths = [-1, 0, 9e12, "3:20", null, {}];
  const { body } = await send("navidrome", lengths.map((durationMs, n) => live({ id: `d${n}`, item: { ...item, id: `d${n}`, durationMs } })));
  expect([body.added, body.rejected]).toEqual([6, []]);
  const odd = await send("navidrome", [live({ id: "odd", item: { id: "odd", title: 7, artist: ["A"], album: {}, mbid: 5, path: 12 } })]);
  expect(odd.body.added).toBe(1);
  expect((await send("navidrome", [{ ...live({ id: "half" }), startedAt: undefined, reportedAt: T }])).body.rejected).toHaveLength(1);
});

test("impossible times are refused", async () => {
  const { body } = await send("navidrome", [
    live({ startedAt: undefined, endedAt: T, playedMs: 1000 }), live({ playedMs: 1e300 }), live({ endedAt: T - 1 }), live({ id: "\ud800" }),
    live({ playedMs: -5 }), live({ endedAt: T + 10, playedMs: 45_000 }), live({ startedAt: Date.UTC(2001, 0, 1), endedAt: T }),
  ]);
  expect([body.added, body.rejected.length]).toEqual([0, 7]);
});

test("an open page cannot act for whoever signed in after it", async () => {
  navidromeUsers.alex = { id: "n2", password: "pw" };
  await login("navidrome", "sam", "pw");
  const alex = await login("navidrome", "alex", "pw");
  const body = { server: "jellyfin", username: "sam", password: "jelly" };
  expect((await call("link", { cookie: alex, body, headers: { "X-Backspin-Viewer": "999" } })).status).toBe(409);
  expect((await call("me", { cookie: alex })).body.accounts).toHaveLength(1);
});

test("a connect request that finishes after a disconnect does not undo it", async () => {
  const main = await login("navidrome", "sam", "pw");
  await call("link", { cookie: main, body: { server: "jellyfin", username: "sam", password: "jelly" } });
  const other = await login("jellyfin", "sam", "jelly");
  let finish = () => {};
  const slowBody = new ReadableStream({
    start(controller) {
      finish = () => {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ server: "navidrome", username: "sam", password: "pw" })));
        controller.close();
      };
    },
  });
  const pending = handle(new Request("http://x/api/link", {
    method: "POST", body: slowBody, headers: { "Content-Type": "application/json", Cookie: other, "X-Backspin-Viewer": viewers.get(other)! },
  }));
  expect((await call("unlink", { cookie: main, body: { server: "jellyfin" } })).status).toBe(200);
  finish();
  expect((await pending).status).toBe(409);
  expect((await call("me", { cookie: other })).body.accounts).toHaveLength(1);
});

test("a connect that was overtaken by connecting and disconnecting does not take effect", async () => {
  const [one, two] = [await login("navidrome", "sam", "pw"), await login("navidrome", "sam", "pw")];
  const body = { server: "jellyfin", username: "sam", password: "jelly" };
  let finish = () => {};
  const slowBody = new ReadableStream({
    start(controller) {
      finish = () => {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        controller.close();
      };
    },
  });
  const pending = handle(new Request("http://x/api/link", {
    method: "POST", body: slowBody, headers: { "Content-Type": "application/json", Cookie: two, "X-Backspin-Viewer": viewers.get(two)! },
  }));
  expect((await call("link", { cookie: one, body })).status).toBe(200);
  expect((await call("unlink", { cookie: one, body: { server: "jellyfin" } })).status).toBe(200);
  finish();
  expect((await pending).status).toBe(409);
  expect((await call("me", { cookie: one })).body.accounts).toHaveLength(1);
});

test("an old tab cannot sign out whoever came after", async () => {
  const cookie = await login("navidrome", "sam", "pw");
  expect((await call("logout", { cookie, body: {}, headers: { "X-Backspin-Viewer": "999" } })).status).toBe(409);
  expect((await call("me", { cookie })).status).toBe(200);
  expect((await call("logout", { cookie, body: {} })).status).toBe(200);
  expect((await call("logout", { cookie, body: {} })).status).toBe(200);
});

test("signing in to one account gives no fresh tries at another", async () => {
  const guess = () => call("login", { body: { server: "navidrome", username: "alex", password: "no" } });
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    statuses.push((await guess()).status);
    if (i === 2) await login("navidrome", "sam", "pw");
  }
  expect(statuses).toEqual([401, 401, 401, 401, 429, 429]);
});

test("matching only related tracks gives the same result as matching all of them", async () => {
  const { openDatabase } = await import("../src/db.ts");
  const { ingest } = await import("../src/ingest.ts");
  const { cluster } = await import("../src/match.ts");
  let seed = 5;
  const random = (n: number) => ((seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 7) % n;
  const pick = <V>(values: V[]): V => values[random(values.length)]!;
  const uuid = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
  for (let round = 0; round < 60; round++) {
    const db = openDatabase(":memory:");
    for (let n = 0; n < 25; n++) {
      const server = pick(["navidrome", "jellyfin"] as const);
      const { rejected } = ingest(db, server, { plays: [live({
        id: `p${n}`, user: { key: "k", id: "u" }, startedAt: T + n * 1e6, playedMs: pick([5000, 60_000]),
        item: { id: `i${random(8)}`, title: pick(["S", "S (Live)", "T"]), artist: pick(["A", "A; X", "A; Y", null]), album: pick(["O", "Live in P", null]),
          durationMs: pick([null, 1e5, 102_000, 104_000]), path: pick([null, "A/O/1.mp3", "B/O/1.mp3", "/m/A/O/1.mp3"]), mbid: pick([null, null, uuid(1), uuid(2)]) },
      })] });
      expect(rejected).toEqual([]);
    }
    const items = db.query("SELECT * FROM items").all() as any[];
    const { track, uncertain } = cluster(items);
    expect(items.map((i) => [i.track_id, i.uncertain])).toEqual(items.map((i) => [track.get(i.id), uncertain.has(i.id) ? 1 : 0]));
    const { n } = db.query("SELECT count(*) n FROM listens l JOIN items i ON i.id = l.item_id WHERE l.track_id <> i.track_id").get() as any;
    expect(n).toBe(0);
  }
}, 60_000);

test("many files with one ending are left out consistently, one by one or all at once", async () => {
  const { openDatabase } = await import("../src/db.ts");
  const { ingest } = await import("../src/ingest.ts");
  const { cluster, MAX_SAME_ENDING } = await import("../src/match.ts");
  const db = openDatabase(":memory:");
  const add = (server: "navidrome" | "jellyfin", n: number, folder = "CD1/Disc") =>
    ingest(db, server, { plays: [live({ id: `${server}${n}`, user: { key: "k", id: "u" }, item: {
      id: `f${n}`, title: `T${server}${n}`, artist: null, durationMs: 100_000 + n * 5000, path: `/${server}/music/Rip ${n}/${folder}/01.flac` } })] });
  const check = () => {
    const items = db.query("SELECT * FROM items").all() as any[];
    const { track, uncertain } = cluster(items);
    expect(items.map((i) => [i.track_id, i.uncertain])).toEqual(items.map((i) => [track.get(i.id), uncertain.has(i.id) ? 1 : 0]));
    return new Set(items.map((i) => i.track_id)).size;
  };
  for (let n = 0; n < MAX_SAME_ENDING / 2 + 4; n++) {
    add("navidrome", n);
    add("jellyfin", n);
    // The full folder names still tell the files apart.
    expect(check()).toBe(n + 1);
  }
}, 60_000);

test("access is refused without the right credentials", async () => {
  expect((await call("me")).status).toBe(401);
  expect((await call("listens")).status).toBe(401);
  expect((await call("plugin/plays", { body: { plays: [] } })).status).toBe(401);
  expect((await call("login", { body: { server: "navidrome", username: "sam", password: "no" } })).status).toBe(401);
  expect((await call("logout", { body: {}, headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
  expect((await call("logout", { body: {} })).status).toBe(403);
  // Three more failures reach the limit, whoever they were for.
  for (const username of ["a", "b", "c"]) await call("login", { body: { server: "navidrome", username, password: "no" } });
  expect((await call("login", { body: { server: "navidrome", username: "sam", password: "pw" } })).status).toBe(429);
  // Another caller is not locked out by someone guessing.
  const elsewhere = new Request("http://x/api/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ server: "navidrome", username: "sam", password: "pw" }) });
  expect((await handle(elsewhere, "10.0.0.2")).status).toBe(200);
});
