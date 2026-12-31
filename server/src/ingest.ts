import type { Database } from "bun:sqlite";
import type { ServerKind } from "./config.ts";
import { rebuildListens, rematch } from "./listens.ts";
import { UNKNOWN_TITLE } from "./normalize.ts";
import { accountForPlay, type PluginUser, updatePluginUsers } from "./people.ts";

export interface ItemInput {
  id: string;
  title: string;
  artist: string;
  albumArtist: string | null;
  album: string | null;
  durationMs: number | null;
  path: string | null;
  mbid: string | null;
  isrc: string | null;
}

export interface PlayInput {
  feed: string;
  /** Unique among everything this feed ever sends, whoever it is for. */
  sourceId: string;
  item: ItemInput;
  startLo: number;
  startHi: number;
  endedAt: number | null;
  /** When the track's description was true. */
  describedAt: number;
  playedMs: number | null;
  client: string | null;
  device: string | null;
}

export class Invalid extends Error {}

type Fields = Record<string, unknown>;

const EARLIEST = Date.UTC(2000, 0, 1);
const DAY_MS = 86_400_000;
const MAX_PLAYED_MS = 7 * DAY_MS;
const CLOCK_SLACK_MS = 5000;
const UNKNOWN_DURATION_MS = 10 * 60_000;
const MAX_TEXT = 1000;
export const MAX_PLAYS = 1000;

function fields(value: unknown, name: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Invalid(`${name} must be an object`);
  return value as Fields;
}

/** Descriptions only. Anything that is not text counts as missing, because a bad tag must not cost the play. */
function optionalText(from: Fields, key: string): string | null {
  const value = from[key];
  return typeof value === "string" ? value.trim().slice(0, MAX_TEXT).toWellFormed() || null : null;
}

/** IDs and paths must stay exact, so long ones are refused rather than shortened. */
function exactText(from: Fields, key: string): string | null {
  const value = from[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new Invalid(`${key} must be text`);
  if (value.length > 4096) throw new Invalid(`${key} is too long`);
  if (!value.isWellFormed()) throw new Invalid(`${key} contains broken characters`);
  return value;
}

function required(value: string | null, name: string): string {
  if (value === null) throw new Invalid(`${name} is required`);
  return value;
}

function optionalMs(from: Fields, key: string): number | null {
  const value = from[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Invalid(`${key} must be a number`);
  return Math.round(value);
}

function optionalTime(from: Fields, key: string, now: number): number | null {
  const value = optionalMs(from, key);
  if (value !== null && (value < EARLIEST || value > now + DAY_MS)) {
    throw new Invalid(`${key} must be a time in milliseconds, from 2000 to at most a day from now`);
  }
  return value;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISRC = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;

export function parseItem(value: unknown): ItemInput {
  const item = fields(value, "item");
  const duration = typeof item.durationMs === "number" ? Math.round(item.durationMs) : null;
  const mbid = optionalText(item, "mbid")?.toLowerCase() ?? "";
  const isrc = optionalText(item, "isrc")?.toUpperCase().replace(/[-\s]/g, "") ?? "";
  return {
    id: required(exactText(item, "id"), "item.id"),
    // The file may not have been scanned yet. A later report brings the title.
    title: optionalText(item, "title") ?? UNKNOWN_TITLE,
    artist: optionalText(item, "artist") ?? optionalText(item, "albumArtist") ?? "Unknown artist",
    albumArtist: optionalText(item, "albumArtist"),
    album: optionalText(item, "album"),
    // An impossible length is ignored like any other bad tag: the play itself is still good.
    durationMs: duration !== null && duration > 0 && duration <= DAY_MS ? duration : null,
    path: typeof item.path === "string" && item.path.length <= 4096 ? item.path.toWellFormed() || null : null,
    // Badly tagged IDs are ignored: the play itself is still good.
    mbid: UUID.test(mbid) ? mbid : null,
    isrc: ISRC.test(isrc) ? isrc : null,
  };
}

/** Jellyfin writes the same ID with or without dashes, depending on where it comes from. */
export const plainGuid = (id: string) =>
  /^[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}$/i.test(id) ? id.replaceAll("-", "").toLowerCase() : id;

function parseUser(value: unknown, server: ServerKind): PluginUser {
  const user = fields(value, "user");
  // Navidrome gives plugins only a username, which a different person can take over later.
  if (server === "navidrome") return { key: required(exactText(user, "key"), "user.key") };
  return { id: plainGuid(required(exactText(user, "id"), "user.id")), name: exactText(user, "name") };
}

function parsePlay(value: unknown, server: ServerKind, now: number) {
  const play = fields(value, "play");
  if (play.feed !== "live" && play.feed !== "history") throw new Invalid('feed must be "live" or "history"');
  if (play.feed === "history" && server === "jellyfin") throw new Invalid("Jellyfin has no history feed");
  const user = parseUser(play.user, server);
  const item = parseItem(play.item);
  if (server === "jellyfin") item.id = plainGuid(item.id);
  // Navidrome's history does not say how long a song played.
  const played = play.feed === "live" ? optionalMs(play, "playedMs") : null;
  if (played !== null && played > MAX_PLAYED_MS) throw new Invalid("playedMs is longer than a week");
  if (played !== null && played < 0) throw new Invalid("playedMs is negative");
  const playedMs = played;

  const time = (key: string) => optionalTime(play, key, now);
  const [started, ended, reported] = [time("startedAt"), time("endedAt"), time("reportedAt")];
  let range: [number, number];
  let endedAt: number | null = null;
  if (play.feed === "live") {
    if (started === null) throw new Invalid("A live play needs startedAt and endedAt");
    if (ended === null) throw new Invalid("startedAt needs endedAt");
    if (ended < started) throw new Invalid("endedAt is before startedAt");
    if (ended - started > MAX_PLAYED_MS) throw new Invalid("The play lasts longer than a week");
    if (playedMs !== null && playedMs > ended - started + CLOCK_SLACK_MS) {
      throw new Invalid("playedMs is longer than the time between startedAt and endedAt");
    }
    range = [started, started];
    endedAt = ended;
  } else if (reported !== null) {
    // The source does not say whether this is the start or the stop.
    range = [reported - (item.durationMs ?? UNKNOWN_DURATION_MS), reported];
  } else throw new Invalid("A play from history needs reportedAt");
  if (range[0] < EARLIEST - DAY_MS) throw new Invalid("The play would start before 2000");

  const parsed: PlayInput = {
    feed: `${server}-${play.feed}`,
    sourceId: required(exactText(play, "id"), "id"),
    item, startLo: range[0], startHi: range[1], endedAt, playedMs,
    describedAt: time("describedAt") ?? endedAt ?? range[1],
    client: optionalText(play, "client"), device: optionalText(play, "device"),
  };
  return { user, play: parsed };
}

export interface Owner {
  personId: number;
  accountId: number | null;
}

const describe = (i: ItemInput) => [i.title, i.artist, i.albumArtist, i.album, i.durationMs, i.path, i.mbid, i.isrc] as const;

export type Stored = "added" | "known" | "moved";

/**
 * Stores plays and brings listens up to date. A play that is already here stays as
 * it is, except that with `correctTimes` it takes over a different time. Only
 * imports use that, where the person says which timezone the file is in.
 */
export function storePlays(
  db: Database, source: string, entries: { owner: Owner; play: PlayInput }[], { correctTimes = false } = {},
): Stored[] {
  type Known = { id: number; described_at: number } & Record<
    "title" | "artist" | "album_artist" | "album" | "duration_ms" | "path" | "mbid" | "isrc", string | number | null
  >;
  const findItem = db.query<Known, [string, string]>("SELECT * FROM items WHERE source = ? AND external_id = ?");
  const addItem = db.query(
    `INSERT INTO items (source, external_id, described_at, title, artist, album_artist, album, duration_ms, path, mbid, isrc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const describeItem = db.query(
    `UPDATE items SET described_at = ?, title = ?, artist = ?, album_artist = ?, album = ?, duration_ms = ?, path = ?,
       mbid = ?, isrc = ? WHERE id = ?`,
  );
  const seen = db.query<{ id: number; item_id: number; start_hi: number }, [string, string, string]>(
    "SELECT id, item_id, start_hi FROM observations WHERE feed = ? AND scope = ? AND source_id = ?",
  );
  const move = db.query("UPDATE observations SET start_lo = ?, start_hi = ?, ended_at = ? WHERE id = ?");
  const insert = db.query(
    `INSERT INTO observations (person_id, account_id, item_id, feed, scope, source_id, start_lo, start_hi, ended_at,
       played_ms, client, device, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = Date.now();
  const changedItems = new Set<number>();
  const touched = new Map<number, Set<number>>();
  const stored = entries.map(({ owner, play }): Stored => {
    const scope = owner.accountId === null ? `person:${owner.personId}` : `account:${owner.accountId}`;
    // Sending an old play again changes nothing, not even the description of its track.
    const old = seen.get(play.feed, scope, play.sourceId);
    if (old && correctTimes && old.start_hi !== play.startHi) {
      move.run(play.startLo, play.startHi, play.endedAt, old.id);
      touched.set(owner.personId, (touched.get(owner.personId) ?? new Set()).add(old.item_id));
      return "moved";
    }
    if (old) return "known";
    const description = describe(play.item);
    const known = findItem.get(source, play.item.id);
    const itemId = known?.id ?? Number(addItem.run(source, play.item.id, play.describedAt, ...description).lastInsertRowid);
    if (!known) changedItems.add(itemId);
    insert.run(
      owner.personId, owner.accountId, itemId, play.feed, scope, play.sourceId,
      play.startLo, play.startHi, play.endedAt, play.playedMs, play.client, play.device, now,
    );
    touched.set(owner.personId, (touched.get(owner.personId) ?? new Set()).add(itemId));
    if (known && play.describedAt >= known.described_at) {
      const [next, current] = [JSON.stringify(description), JSON.stringify([
        known.title, known.artist, known.album_artist, known.album, known.duration_ms, known.path, known.mbid, known.isrc,
      ])];
      if (play.describedAt > known.described_at || next > current) {
        describeItem.run(play.describedAt, ...description, itemId);
        if (next !== current) changedItems.add(itemId);
      }
    }
    return "added";
  });
  if (changedItems.size) rematch(db, changedItems);
  const trackOf = db.query<{ track_id: number }, [number]>("SELECT track_id FROM items WHERE id = ?");
  for (const [personId, itemIds] of touched) {
    rebuildListens(db, personId, [...itemIds].map((id) => trackOf.get(id)!.track_id));
  }
  return stored;
}

export interface IngestResult {
  added: number;
  known: number;
  rejected: { index: number; error: string }[];
}

/** One bad play is reported back and never blocks the rest. */
export function ingest(db: Database, server: ServerKind, body: unknown): IngestResult {
  const { plays } = fields(body, "body");
  if (!Array.isArray(plays)) throw new Invalid("plays must be a list");
  if (plays.length > MAX_PLAYS) throw new Invalid(`Send at most ${MAX_PLAYS} plays at once`);
  const now = Date.now();
  const rejected: IngestResult["rejected"] = [];
  const parsed: ReturnType<typeof parsePlay>[] = [];
  plays.forEach((value, index) => {
    try {
      parsed.push(parsePlay(value, server, now));
    } catch (error) {
      if (!(error instanceof Invalid)) throw error;
      rejected.push({ index, error: error.message });
    }
  });
  return db
    .transaction(() => {
      const entries = parsed.map(({ user, play }) => {
        const account = accountForPlay(db, server, user);
        return { owner: { personId: account.person_id, accountId: account.id }, play };
      });
      const added = storePlays(db, server, entries).filter((s) => s === "added").length;
      return { added, known: entries.length - added, rejected };
    })
    .immediate();
}

/** Takes the full list of users the Navidrome plugin can see right now. Answers with the markers it should remove, and how much of each history is here. */
export function ingestUsers(db: Database, server: ServerKind, body: unknown) {
  if (server !== "navidrome") throw new Invalid("Only the Navidrome plugin sends users");
  const { users } = fields(body, "body");
  if (!Array.isArray(users)) throw new Invalid("users must be a list");
  const parsed = users.map((value) => {
    const user = fields(value, "user");
    const markers = user.markers ?? [];
    if (!Array.isArray(markers) || markers.some((m) => typeof m !== "string")) throw new Invalid("markers must be a list of texts");
    return { key: required(exactText(user, "key"), "key"), name: required(exactText(user, "name"), "name"), markers: markers as string[] };
  });
  if (new Set(parsed.map((u) => u.key)).size < parsed.length) throw new Invalid("Each key may appear once");
  db.transaction(() => updatePluginUsers(db, server, parsed))();
  // Lets the plugin notice that this database was restored or replaced, and send its history again.
  const count = db.query<{ n: number }, [string, string]>(
    `SELECT count(*) n FROM observations WHERE feed = 'navidrome-history'
       AND account_id = (SELECT account_id FROM plugin_keys WHERE server = ? AND key = ?)`,
  );
  const history = Object.fromEntries(parsed.map((u) => [u.key, count.get(server, u.key)!.n]));
  // Used or unknown, none of these markers is needed any more.
  return { done: parsed.flatMap((u) => u.markers), history };
}
