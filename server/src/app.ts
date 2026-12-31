import type { Database } from "bun:sqlite";
import { createHash, timingSafeEqual } from "node:crypto";
import { join, normalize as normalizePath } from "node:path";
import type { Config, ServerKind } from "./config.ts";
import { importPlaybackReporting, importSpotify } from "./imports.ts";
import { ingest, ingestUsers, Invalid, plainGuid } from "./ingest.ts";
import { isTimeZone, startOfDay } from "./localtime.ts";
import { flushToDisk } from "./db.ts";
import { type Identity, LoginFailed, Logins } from "./logins.ts";
import { handlePlaylists, playlistState, savePlaylist } from "./playlists.ts";
import { NotNow, Queues } from "./queues.ts";
import { type Period, rewind } from "./rewind.ts";
import { readAnswers, Workbench } from "./work.ts";
import { type Account, accountById, accountForLogin, accountsOf, awaitsPlugin, linkAccount, LinkConflict, newMarker, revisionOf, unlinkAccount } from "./people.ts";

const COOKIE = "backspin_session";
const SESSION_MS = 90 * 86_400_000;
/**
 * Failed sign-ins allowed per caller. The first limit stays below Navidrome's own
 * five per 20 seconds, which everyone using backspin shares.
 */
const ATTEMPT_LIMITS = [{ count: 4, ms: 25_000 }, { count: 10, ms: 5 * 60_000 }];
const MAX_INGEST_BYTES = 8 * 1024 * 1024;
const MAX_FORM_BYTES = 16 * 1024;
export const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const VIEWER_HEADER = "X-Backspin-Viewer";
type Viewer = Account & { revision: string };

class SignedOut extends HttpError {
  constructor() {
    super(401, "Your session has ended. Sign in again");
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest();
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });

const PAGE_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

async function readBody(request: Request, limit: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) throw new HttpError(413, "This is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(request: Request, limit: number): Promise<any> {
  if (!/^application\/json\b/i.test(request.headers.get("Content-Type") ?? "")) throw new HttpError(415, "Send JSON");
  const body = await readBody(request, limit);
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "Request is not valid JSON");
  }
}

export function createApp(config: Config, db: Database) {
  const logins = new Logins(config);
  const workbench = new Workbench(db);
  handlePlaylists(workbench);
  const queues = new Queues(db, workbench);
  /** Failed sign-ins and new Quick Connect codes, counted per caller. */
  const attempts = new Map<string, number[]>();
  const tokens = (Object.keys(config.servers) as ServerKind[]).map((kind) => ({
    kind, hash: sha256(config.servers[kind]!.token),
  }));

  const sessionToken = (request: Request) =>
    request.headers.get("Cookie")?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`))?.[1];

  /** The account that signed in. Its person decides which history is visible. */
  function requireAccount(request: Request): Account {
    const token = sessionToken(request);
    const account = token && db
      .query<Account, [string, number]>(
        "SELECT a.* FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ? AND s.expires_at > ?",
      )
      .get(sha256(token).toString("hex"), Date.now());
    if (!account) throw new SignedOut();
    return account;
  }

  /**
   * For requests that change something. The page names the account it is showing,
   * so an old tab cannot act for whoever signed in after it was opened. Other
   * sites cannot send this header at all.
   */
  function requireViewer(request: Request): Viewer {
    const account = requireAccount(request);
    if (request.headers.get(VIEWER_HEADER) !== String(account.id)) {
      throw new HttpError(409, "Someone else has signed in since this page was opened. Reload it");
    }
    return { ...account, revision: revisionOf(db, account.person_id) };
  }

  /** Call after waiting for anything: accounts may have been connected or disconnected meanwhile. */
  function stillViewer(request: Request, before: Viewer): Viewer {
    const now = requireViewer(request);
    if (now.revision !== before.revision) throw new HttpError(409, "Your accounts changed meanwhile. Try again");
    return now;
  }

  const cookie = (value: string, maxAge: number) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.secureCookies ? "; Secure" : ""}`;

  function endSession(request: Request) {
    const token = sessionToken(request);
    if (token) db.query("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token).toString("hex"));
  }

  function countAttempt(key: string) {
    const now = Date.now();
    const oldest = now - ATTEMPT_LIMITS.at(-1)!.ms;
    for (const [k, times] of attempts) if ((times.at(-1) ?? 0) < oldest) attempts.delete(k);
    const times = (attempts.get(key) ?? []).filter((t) => t > oldest);
    if (ATTEMPT_LIMITS.some(({ count, ms }) => times.filter((t) => t > now - ms).length >= count)) {
      throw new HttpError(429, "Too many attempts. Wait a few minutes and try again");
    }
    attempts.set(key, [...times, now]);
  }

  /** With `linkTo`, adds the account to that person. Otherwise starts a session for the account. */
  async function completeLogin(request: Request, server: ServerKind, who: Identity, linkTo: Viewer | null): Promise<Response> {
    if (linkTo) linkTo = stillViewer(request, linkTo);
    const { account, marker } = db
      .transaction(() => {
        const found = accountForLogin(db, server, server === "jellyfin" ? { ...who, id: plainGuid(who.id) } : who);
        if (linkTo) linkAccount(db, linkTo.person_id, found);
        return { account: found, marker: who.subsonic && awaitsPlugin(db, found) ? newMarker(db, found) : null };
      })
      .immediate();
    if (marker) {
      // Signing in still works without it. The page then says no plays have arrived yet.
      await logins.leaveMarker(who.subsonic!, marker).catch((e) => console.warn("Could not mark a Navidrome account:", e.message));
    }
    if (linkTo) return json(describe(requireAccount(request)));
    endSession(request);
    db.query("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    db.query("INSERT INTO sessions VALUES (?, ?, ?)").run(sha256(token).toString("hex"), account.id, Date.now() + SESSION_MS);
    return json(describe(accountById(db, account.id)), 200, { "Set-Cookie": cookie(token, SESSION_MS / 1000) });
  }

  function describe(viewer: Account) {
    const totals = db
      .query<{ listens: number; skips: number; first: number | null; last: number | null; estimated: number; untimed: number }, [number]>(
        `SELECT coalesce(sum(counted), 0) listens, coalesce(sum(1 - counted), 0) skips, min(started_at) first,
           max(started_at) last, coalesce(sum(estimated AND counted AND played_ms IS NOT NULL), 0) estimated,
           coalesce(sum(counted AND played_ms IS NULL), 0) untimed FROM listens WHERE person_id = ?`,
      )
      .get(viewer.person_id)!;
    const { n: uncertain } = db
      .query<{ n: number }, [number]>(
        `SELECT count(DISTINCT i.id) n FROM observations o JOIN items i ON i.id = o.item_id WHERE o.person_id = ? AND i.uncertain`,
      )
      .get(viewer.person_id)!;
    return {
      viewer: viewer.id,
      accounts: accountsOf(db, viewer.person_id).map((a) => ({
        server: a.server, username: a.username, current: a.id === viewer.id, waiting: awaitsPlugin(db, a),
      })),
      history: { ...totals, uncertain },
    };
  }

  function serverOf(value: unknown): ServerKind {
    if ((value === "navidrome" || value === "jellyfin") && config.servers[value]) return value;
    throw new HttpError(400, "Unknown server");
  }

  function pluginServer(request: Request): ServerKind {
    const given = sha256(request.headers.get("Authorization")?.match(/^Bearer (.+)$/i)?.[1] ?? "");
    const match = tokens.find((t) => timingSafeEqual(t.hash, given));
    if (!match) throw new HttpError(401, "Unknown plugin token");
    return match.kind;
  }

  function listens(request: Request, url: URL): Response {
    const person = requireAccount(request).person_id;
    const number = (key: string, fallback: number) => {
      const raw = url.searchParams.get(key);
      const value = raw === null || raw === "" ? fallback : Number(raw);
      if (!Number.isSafeInteger(value)) throw new HttpError(400, `${key} must be a whole number`);
      return value;
    };
    const limit = Math.min(Math.max(number("limit", 100), 1), 1000);
    const rows = db
      .query(
        `SELECT l.started_at startedAt, l.played_ms playedMs, l.estimated, l.counted, l.feeds, l.track_id trackId,
           i.title, i.artist, i.album
         FROM listens l JOIN items i ON i.id = l.item_id
         WHERE l.person_id = ? AND l.started_at >= ? AND l.started_at < ?
         ORDER BY l.started_at DESC, l.id DESC LIMIT ?`,
      )
      .all(person, number("from", 0), number("to", Number.MAX_SAFE_INTEGER), limit) as any[];
    return json({
      listens: rows.map((r) => ({ ...r, estimated: !!r.estimated, counted: !!r.counted, feeds: r.feeds.split(",") })),
    });
  }

  /** Uploads are sent as a raw file, which another site's page cannot do without permission. */
  async function upload(request: Request): Promise<Buffer> {
    if (request.headers.get("Content-Type") !== "application/octet-stream") throw new HttpError(415, "Send the file itself");
    const data = await readBody(request, MAX_UPLOAD_BYTES);
    if (!data.length) throw new HttpError(400, "This file is empty");
    return data;
  }

  function readPeriod(value: (key: string) => unknown): Period {
    const [from, to, zone] = ["from", "to", "timezone"].map((key) => String(value(key) ?? "")) as [string, string, string];
    if (!isTimeZone(zone)) throw new HttpError(400, "Unknown timezone");
    const start = startOfDay(from, zone);
    // Up to the first moment of the day after the last one.
    const last = startOfDay(to, "UTC");
    const end = last === null ? null : startOfDay(new Date(last + 86_400_000).toISOString().slice(0, 10), zone);
    if (start === null || end === null) throw new HttpError(400, "Give both dates as YYYY-MM-DD");
    if (start >= end) throw new HttpError(400, "The first day must come before the last");
    return { from, to, start, end, zone };
  }

  async function api(request: Request, url: URL, caller: string): Promise<Response> {
    const route = `${request.method} ${url.pathname}`;
    if (route === "GET /api/health") return json({ ok: true });
    if (route === "POST /api/plugin/plays") {
      const server = pluginServer(request);
      return json(ingest(db, server, await readJson(request, MAX_INGEST_BYTES)));
    }
    if (route === "POST /api/plugin/work") {
      const server = pluginServer(request);
      const body = await readJson(request, MAX_INGEST_BYTES);
      const answers = readAnswers(body);
      if (answers.length) db.transaction(() => workbench.finish(server, answers)).immediate();
      const seconds = typeof body.waitSeconds === "number" ? Math.min(Math.max(body.waitSeconds, 0), 25) : 0;
      return json({ work: await workbench.collect(server, seconds * 1000, request.signal) });
    }
    if (route === "POST /api/plugin/users") {
      return json(ingestUsers(db, pluginServer(request), await readJson(request, MAX_INGEST_BYTES)));
    }

    // Browser routes. A page on another site must not be able to act for the viewer.
    if (request.method !== "GET" && request.headers.get("Sec-Fetch-Site") === "cross-site") {
      throw new HttpError(403, "Request came from another site");
    }
    switch (route) {
      case "GET /api/setup":
        return json({ servers: Object.keys(config.servers), quickConnect: await logins.quickConnectEnabled() });
      case "GET /api/me":
        return json(describe(requireAccount(request)));
      case "GET /api/rewind":
        return json(rewind(db, requireAccount(request).person_id, readPeriod((key) => url.searchParams.get(key))));
      case "GET /api/queues":
        return json(queues.show(accountsOf(db, requireAccount(request).person_id)));
      case "POST /api/queues": {
        const accounts = accountsOf(db, requireViewer(request).person_id);
        queues.ask(accounts);
        return json(queues.show(accounts));
      }
      case "GET /api/queues/move": {
        const state = queues.moveState(requireAccount(request).person_id, url.searchParams.get("id") ?? "");
        if (!state) throw new HttpError(404, "Not found");
        return json(state);
      }
      case "POST /api/queues/move": {
        const before = requireViewer(request);
        const body = await readJson(request, MAX_FORM_BYTES);
        const accounts = accountsOf(db, stillViewer(request, before).person_id);
        const end = (value: any) => {
          const account = accounts.find((a) => a.server === value?.server);
          if (!account || typeof value.id !== "string") throw new HttpError(400, "Unknown device");
          return [account, value.id] as [Account, string];
        };
        return json(queues.move(...end(body?.from), ...end(body?.to), body?.interrupt === true));
      }
      case "POST /api/queues/undo": {
        const before = requireViewer(request);
        const body = await readJson(request, MAX_FORM_BYTES);
        return json(queues.undo(stillViewer(request, before).person_id, String(body?.id)));
      }
      case "GET /api/playlist": {
        const state = playlistState(db, requireAccount(request).person_id, Number(url.searchParams.get("id")));
        if (!state) throw new HttpError(404, "Not found");
        return json(state);
      }
      case "POST /api/playlist": {
        const before = requireViewer(request);
        const body = await readJson(request, MAX_FORM_BYTES);
        const viewer = stillViewer(request, before);
        const server = serverOf(body?.server);
        const period = readPeriod((key) => body?.[key]);
        const name = typeof body?.name === "string" ? body.name.trim().slice(0, 100) : "";
        if (!name) throw new HttpError(400, "Give the playlist a name");
        const account = accountsOf(db, viewer.person_id).find((a) => a.server === server);
        if (!account) throw new HttpError(409, "Connect that account first");
        const problem = workbench.problem(account);
        if (problem) throw new HttpError(409, problem);
        const state = db.transaction(() => savePlaylist(db, workbench, account, period, name)).immediate();
        if (!state) throw new HttpError(409, "Nothing was played in this period");
        return json(state);
      }
      case "GET /api/listens":
        return listens(request, url);
      case "POST /api/login":
      case "POST /api/link": {
        const linkTo = route.endsWith("/link") ? requireViewer(request) : null;
        const body = await readJson(request, MAX_FORM_BYTES);
        const server = serverOf(body?.server);
        const { username, password } = body;
        if (typeof username !== "string" || !username.trim() || typeof password !== "string") {
          throw new HttpError(400, "Enter a username and password");
        }
        const key = JSON.stringify([caller, "password"]);
        countAttempt(key);
        const who = await logins.password(server, username.trim(), password);
        // Forget this attempt only, so signing in to one account gives no fresh tries at another.
        attempts.get(key)?.pop();
        return completeLogin(request, server, who, linkTo);
      }
      case "POST /api/quick-connect":
        countAttempt(JSON.stringify([caller, "quick-connect"]));
        return json(await logins.startQuickConnect());
      case "POST /api/quick-connect/finish": {
        const body = await readJson(request, MAX_FORM_BYTES);
        const linkTo = body?.link === true ? requireViewer(request) : null;
        const who = await logins.finishQuickConnect(String(body?.id));
        return who ? completeLogin(request, "jellyfin", who, linkTo) : json({ waiting: true }, 202);
      }
      case "POST /api/import/spotify": {
        const before = requireViewer(request);
        const data = await upload(request);
        return json(importSpotify(db, stillViewer(request, before).person_id, data, url.searchParams.get("name") ?? ""));
      }
      case "POST /api/import/playback-reporting": {
        const before = requireViewer(request);
        const zone = url.searchParams.get("timezone") ?? "";
        if (!isTimeZone(zone)) throw new HttpError(400, "Choose the timezone your Jellyfin server uses");
        const data = await upload(request);
        const account = accountsOf(db, stillViewer(request, before).person_id).find((a) => a.server === "jellyfin");
        if (!account) throw new HttpError(409, "Connect your Jellyfin account first");
        return json(importPlaybackReporting(db, account, data, zone));
      }
      case "POST /api/logout":
        if (request.headers.get(VIEWER_HEADER) === null) throw new HttpError(403, "Sign out from the page itself");
        try {
          requireViewer(request);
        } catch (error) {
          // Nobody is signed in any more, which is what was asked for.
          if (!(error instanceof SignedOut)) throw error;
        }
        endSession(request);
        return json({ ok: true }, 200, { "Set-Cookie": cookie("", 0) });
      case "POST /api/unlink": {
        const before = requireViewer(request);
        const server = serverOf((await readJson(request, MAX_FORM_BYTES))?.server);
        const viewer = stillViewer(request, before);
        if (server === viewer.server) throw new HttpError(409, "You are signed in with this account. Sign out instead");
        const done = db.transaction(() => unlinkAccount(db, viewer.person_id, server)).immediate();
        if (!done) throw new HttpError(409, "This account is not connected");
        return json(describe(viewer));
      }
    }
    throw new HttpError(404, "Not found");
  }

  async function page(request: Request, url: URL): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") throw new HttpError(405, "Not allowed");
    let path: string;
    try {
      path = normalizePath(decodeURIComponent(url.pathname));
    } catch {
      throw new HttpError(400, "Bad address");
    }
    const asset = path !== "/" && !path.includes("..") && !path.includes("\0") ? Bun.file(join(config.webDir, path)) : null;
    if (asset && (await asset.exists())) {
      const lasting = /-[a-z0-9]{8}\.\w+$/.test(path);
      return new Response(asset, {
        headers: { ...PAGE_HEADERS, "Cache-Control": lasting ? "public, max-age=31536000, immutable" : "no-cache" },
      });
    }
    if (/\.\w+$/.test(path)) throw new HttpError(404, "Not found");
    if (path !== "/") return new Response(null, { status: 302, headers: { Location: "/" } });
    return new Response(Bun.file(join(config.webDir, "index.html")), { headers: { ...PAGE_HEADERS, "Cache-Control": "no-cache" } });
  }

  return async function handle(request: Request, caller = ""): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (!url.pathname.startsWith("/api/")) return await page(request, url);
      const changes = () => db.query<{ n: number }, []>("SELECT total_changes() n").get()!.n;
      const before = changes();
      const response = await api(request, url, caller);
      // Whoever sent something may forget it once we say yes, so it has to be safe by then.
      // Work can simply be asked for again, and someone is waiting for it.
      if (request.method === "POST" && url.pathname !== "/api/plugin/work" && changes() !== before) await flushToDisk(db);
      return response;
    } catch (error) {
      if (error instanceof SignedOut) return json({ error: error.message, signedOut: true }, 401);
      if (error instanceof HttpError || error instanceof LoginFailed) return json({ error: error.message }, error.status);
      if (error instanceof Invalid) return json({ error: error.message }, 400);
      if (error instanceof NotNow) return json({ error: error.message, playing: error.playing }, 409);
      if (error instanceof LinkConflict) return json({ error: error.message }, 409);
      console.error(`${request.method} ${url.pathname} failed:`, error);
      return json({ error: "Something went wrong" }, 500);
    }
  };
}
