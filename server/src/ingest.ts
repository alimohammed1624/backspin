import type { Database } from "bun:sqlite";
import type { ServerKind } from "./config.ts";
import { rebuildListens, rematch } from "./listens.ts";
import { resolveAccount } from "./people.ts";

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
  sourceId: string;
  item: ItemInput;
  startLo: number;
  startHi: number;
  playedMs: number | null;
  client: string | null;
  device: string | null;
}

export class Invalid extends Error {}

type Fields = Record<string, unknown>;

const EARLIEST = Date.UTC(2000, 0, 1);
const DAY_MS = 86_400_000;
const UNKNOWN_DURATION_MS = 10 * 60_000;
const MAX_TEXT = 1000;
export const MAX_PLAYS = 1000;

function fields(value: unknown, name: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Invalid(`${name} must be an object`);
  return value as Fields;
}

function optionalText(from: Fields, key: string, max = MAX_TEXT): string | null {
  const value = from[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Invalid(`${key} must be text`);
  return value.trim().slice(0, max) || null;
}

/** IDs and paths must stay exact, so long ones are refused rather than shortened. */
function exactText(from: Fields, key: string): string | null {
  const value = from[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new Invalid(`${key} must be text`);
  if (value.length > 4096) throw new Invalid(`${key} is too long`);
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
    throw new Invalid(`${key} must be a time in milliseconds between 2000 and today`);
  }
  return value;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISRC = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;

export function parseItem(value: unknown): ItemInput {
  const item = fields(value, "item");
  const duration = optionalMs(item, "durationMs");
  const mbid = optionalText(item, "mbid")?.toLowerCase() ?? "";
  const isrc = optionalText(item, "isrc")?.toUpperCase().replace(/[-\s]/g, "") ?? "";
  return {
    id: required(exactText(item, "id"), "item.id"),
    title: required(optionalText(item, "title"), "item.title"),
    artist: optionalText(item, "artist") ?? optionalText(item, "albumArtist") ?? "Unknown artist",
    albumArtist: optionalText(item, "albumArtist"),
    album: optionalText(item, "album"),
    durationMs: duration !== null && duration > 0 ? duration : null,
    path: exactText(item, "path"),
    // Badly tagged IDs are ignored: the play itself is still good.
    mbid: UUID.test(mbid) ? mbid : null,
    isrc: ISRC.test(isrc) ? isrc : null,
  };
}

function parsePlay(value: unknown, server: ServerKind, now: number) {
  const play = fields(value, "play");
  if (play.feed !== "live" && play.feed !== "history") throw new Invalid('feed must be "live" or "history"');
  if (play.feed === "history" && server === "jellyfin") throw new Invalid("Jellyfin has no history feed");
  const user = fields(play.user, "user");
  const [userId, userName] = [exactText(user, "id"), exactText(user, "name")];
  if (userId === null && userName === null) throw new Invalid("user needs an id or a name");
  const item = parseItem(play.item);
  const played = optionalMs(play, "playedMs");
  const playedMs = played === null ? null : Math.max(0, played);

  const [started, ended, reported] = (["startedAt", "endedAt", "reportedAt"] as const).map((k) => optionalTime(play, k, now));
  let range: [number, number];
  if (started != null) range = [started, started];
  else if (ended != null && playedMs !== null) range = [ended - playedMs, ended - playedMs];
  // The source does not say whether this is the start or the stop.
  else if (reported != null) range = [reported - (item.durationMs ?? UNKNOWN_DURATION_MS), reported];
  else throw new Invalid("Give startedAt, endedAt with playedMs, or reportedAt");

  const parsed: PlayInput = {
    feed: `${server}-${play.feed}`,
    sourceId: required(exactText(play, "id"), "id"),
    item, startLo: range[0], startHi: range[1], playedMs,
    client: optionalText(play, "client"), device: optionalText(play, "device"),
  };
  return { user: { id: userId, name: userName }, play: parsed };
}

export interface Owner {
  personId: number;
  accountId: number | null;
}

/** Stores plays and brings listens up to date. Returns which ones were new. */
export function storePlays(db: Database, source: string, entries: { owner: Owner; play: PlayInput }[]): boolean[] {
  const findItem = db.query<{ id: number; track_id: number | null }, [string, string]>(
    "SELECT id, track_id FROM items WHERE source = ? AND external_id = ?",
  );
  // A later report may know more than the first one did. Tags the user has since corrected win too.
  const saveItem = db.query<{ id: number }, (string | number | null)[]>(
    `INSERT INTO items (source, external_id, title, artist, album_artist, album, duration_ms, path, mbid, isrc)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT (source, external_id) DO UPDATE SET
       title = ?3, artist = ?4, album_artist = coalesce(?5, album_artist), album = coalesce(?6, album),
       duration_ms = coalesce(?7, duration_ms), path = coalesce(?8, path),
       mbid = coalesce(?9, mbid), isrc = coalesce(?10, isrc)
     WHERE title <> ?3 OR artist <> ?4 OR album_artist IS NOT coalesce(?5, album_artist)
       OR album IS NOT coalesce(?6, album) OR duration_ms IS NOT coalesce(?7, duration_ms)
       OR path IS NOT coalesce(?8, path) OR mbid IS NOT coalesce(?9, mbid) OR isrc IS NOT coalesce(?10, isrc)
     RETURNING id`,
  );
  const insert = db.query(
    `INSERT INTO observations
       (person_id, account_id, item_id, feed, scope, source_id, start_lo, start_hi, played_ms, client, device, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (feed, scope, source_id) DO NOTHING`,
  );
  const now = Date.now();
  let itemsChanged = false;
  const touched = new Map<number, Set<number>>();
  const added = entries.map(({ owner, play }) => {
    const i = play.item;
    const saved = saveItem.get(source, i.id, i.title, i.artist, i.albumArtist, i.album, i.durationMs, i.path, i.mbid, i.isrc);
    if (saved) itemsChanged = true;
    const itemId = findItem.get(source, i.id)!.id;
    const scope = owner.accountId === null ? `person:${owner.personId}` : `account:${owner.accountId}`;
    const { changes } = insert.run(
      owner.personId, owner.accountId, itemId, play.feed, scope, play.sourceId,
      play.startLo, play.startHi, play.playedMs, play.client, play.device, now,
    );
    if (changes) touched.set(owner.personId, (touched.get(owner.personId) ?? new Set()).add(itemId));
    return changes > 0;
  });
  if (itemsChanged) rematch(db);
  const trackOf = db.query<{ track_id: number }, [number]>("SELECT track_id FROM items WHERE id = ?");
  for (const [personId, itemIds] of touched) {
    rebuildListens(db, personId, [...itemIds].map((id) => trackOf.get(id)!.track_id));
  }
  return added;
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
      // Resolve every account first: one may be merged into another on the way.
      for (const { user } of parsed) resolveAccount(db, server, user);
      const entries = parsed.map(({ user, play }) => {
        const account = resolveAccount(db, server, user);
        return { owner: { personId: account.person_id, accountId: account.id }, play };
      });
      const added = storePlays(db, server, entries).filter(Boolean).length;
      return { added, known: entries.length - added, rejected };
    })
    .immediate();
}
