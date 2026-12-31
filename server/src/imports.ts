import { Database } from "bun:sqlite";
import { unzipSync } from "fflate";
import { Invalid, type ItemInput, type PlayInput, storePlays } from "./ingest.ts";
import { localToUtc } from "./localtime.ts";
import type { Account } from "./people.ts";

export interface ImportReport {
  added: number;
  known: number;
  /** Already here, but at another time, because the file was imported with another timezone before. */
  moved: number;
  /** Rows left out on purpose, by reason. */
  skipped: Record<string, number>;
  unreadable: number;
  /** Times that daylight saving made ambiguous or impossible. */
  adjustedTimes: number;
  /** The file was copied while its newest rows were still in a second file next to it. */
  maybeIncomplete: boolean;
}

const EARLIEST = Date.UTC(2000, 0, 1);
const DAY_MS = 86_400_000;
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
/** Spotify splits its export into files of about 12 MB. Reading JSON takes many times its size in memory. */
const MAX_JSON_BYTES = 40 * 1024 * 1024;
/** Playback Reporting writes its row about this long after the start. */
const REPORTING_DELAY_MS = 20_000;
/** Servers describe their own tracks better than an export does, so any other description wins. */
const WEAKEST_DESCRIPTION = 0;

const text = (value: unknown) => (typeof value === "string" ? value.trim().slice(0, 1000) || null : null);
const inRange = (time: number) => time >= EARLIEST && time <= Date.now() + DAY_MS;
const newReport = (): ImportReport => ({ added: 0, known: 0, moved: 0, skipped: {}, unreadable: 0, adjustedTimes: 0, maybeIncomplete: false });
const skip = (report: ImportReport, reason: string) => void (report.skipped[reason] = (report.skipped[reason] ?? 0) + 1);

function save(db: Database, source: string, owner: { personId: number; accountId: number | null }, plays: PlayInput[], report: ImportReport) {
  const stored = db
    .transaction(() => storePlays(db, source, plays.map((play) => ({ owner, play })), { correctTimes: true }))
    .immediate();
  for (const s of stored) report[s]++;
  return report;
}

/** Reads the JSON files in an upload, which is either a ZIP or one JSON file. */
function spotifyFiles(data: Uint8Array, name: string): { name: string; rows: unknown[] }[] {
  const single = name || "This file";
  let files: Record<string, Uint8Array> = { [single]: data };
  if (data[0] === 0x50 && data[1] === 0x4b) {
    let size = 0;
    try {
      files = unzipSync(data, {
        filter: (file) => {
          if (!/\.json$/i.test(file.name) || /(^|\/)(__MACOSX\/|\._)/.test(file.name)) return false;
          size += file.originalSize;
          if (size > MAX_UNPACKED_BYTES || file.originalSize > MAX_JSON_BYTES) throw new Invalid("This ZIP is too large once unpacked");
          return true;
        },
      });
    } catch (error) {
      if (error instanceof Invalid) throw error;
      throw new Invalid("This ZIP file is damaged");
    }
  }
  if (Object.values(files).some((f) => f.length > MAX_JSON_BYTES)) throw new Invalid("This file is too large to be from Spotify");
  const result: { name: string; rows: unknown[] }[] = [];
  for (const [name, bytes] of Object.entries(files)) {
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      if (name === single) throw new Invalid("This is not a Spotify ZIP or JSON file");
      throw new Invalid(`${name} is damaged. Nothing was imported`);
    }
    if (Array.isArray(value)) result.push({ name, rows: value });
  }
  return result;
}

const isRow = (row: unknown): row is Record<string, unknown> => typeof row === "object" && row !== null;

export function importSpotify(db: Database, personId: number, data: Uint8Array, fileName = ""): ImportReport {
  const files = spotifyFiles(data, fileName);
  const extended = files.filter((f) => f.rows.some((r) => isRow(r) && "ts" in r && "ms_played" in r));
  if (!extended.length) {
    if (files.some((f) => f.rows.some((r) => isRow(r) && "endTime" in r && "msPlayed" in r))) {
      throw new Invalid("This is Spotify's short account export. Request the Extended streaming history instead");
    }
    throw new Invalid("No Spotify Extended streaming history was found in this file");
  }
  const report = newReport();
  const plays: PlayInput[] = [];
  for (const { name, rows } of extended) {
    const isVideo = /video/i.test(name.split("/").at(-1)!);
    for (const row of rows) {
      if (!isRow(row)) {
        report.unreadable++;
        continue;
      }
      if (row.spotify_episode_uri || row.episode_name) skip(report, "podcasts");
      else if (row.audiobook_uri || row.audiobook_title) skip(report, "audiobooks");
      else if (isVideo) skip(report, "videos");
      else {
        const uri = text(row.spotify_track_uri);
        const title = text(row.master_metadata_track_name);
        const ended = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
        const played = row.ms_played;
        // Spotify blanks the names of tracks it has since removed.
        if (uri && !title) {
          skip(report, "removedTracks");
          continue;
        }
        if (!uri || !title || !inRange(ended) || typeof played !== "number" || !(played >= 0 && played < DAY_MS)) {
          report.unreadable++;
          continue;
        }
        const start = ended - Math.round(played);
        plays.push({
          feed: "spotify", sourceId: `${ended}|${uri}|${played}`,
          item: {
            id: uri, title, artist: text(row.master_metadata_album_artist_name) ?? "Unknown artist", albumArtist: null,
            album: text(row.master_metadata_album_album_name), durationMs: null, path: null, mbid: null, isrc: null,
          },
          startLo: start, startHi: start, endedAt: ended, playedMs: Math.round(played), describedAt: WEAKEST_DESCRIPTION, client: "Spotify", device: null,
        });
      }
    }
  }
  return save(db, "spotify", { personId, accountId: null }, plays, report);
}

/** Splits "Artist - Title (Album)", the only description Playback Reporting keeps. */
export function parseReportedName(name: string): Pick<ItemInput, "title" | "artist" | "album"> {
  let rest = name.trim();
  let album: string | null = null;
  if (rest.endsWith(")")) {
    let depth = 0;
    for (let i = rest.length - 1; i > 0; i--) {
      if (rest[i] === ")") depth++;
      else if (rest[i] === "(" && --depth === 0) {
        if (rest[i - 1] === " ") {
          album = rest.slice(i + 1, -1).trim();
          rest = rest.slice(0, i).trim();
        }
        break;
      }
    }
  }
  const dash = rest.indexOf(" - ");
  const known = (value: string) => (value && value !== "Not Known" ? value : null);
  const artist = dash > 0 ? known(rest.slice(0, dash).trim()) : null;
  const title = dash > 0 ? rest.slice(dash + 3).trim() : rest;
  return { title: title || name.trim() || "Unknown title", artist: artist ?? "Unknown artist", album: album && known(album) };
}

const LOCAL_TIME = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)(?:\.(\d+))?$/;

function openReporting(data: Uint8Array): Database {
  if (!new TextDecoder().decode(data.subarray(0, 15)).startsWith("SQLite format 3")) {
    throw new Invalid("This is not a playback_reporting.db file");
  }
  const copy = Uint8Array.from(data);
  // A database in write-ahead mode cannot be read from memory until it is marked as a normal one.
  if (copy[18] === 2) copy[18] = copy[19] = 1;
  return Database.deserialize(copy, { readonly: true });
}

type ReportingRow = Record<"DateCreated" | "UserId" | "ItemId" | "ItemType" | "ItemName" | "ClientName" | "DeviceName", unknown> & {
  PlayDuration: unknown;
};

export function importPlaybackReporting(db: Database, account: Account, data: Uint8Array, zone: string): ImportReport {
  const upload = openReporting(data);
  const report = newReport();
  report.maybeIncomplete = data[18] === 2;
  const plays: PlayInput[] = [];
  const mine = account.user_id!.replaceAll("-", "").toLowerCase();
  try {
    // Only a plain table. A view could be made to run forever.
    const table = upload.query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'PlaybackActivity'").get();
    const computed = upload.query("SELECT 1 FROM pragma_table_xinfo('PlaybackActivity') WHERE hidden <> 0").get();
    if (!table || computed || /^\s*create\s+virtual\b/i.test(table.sql)) throw new Invalid("This is not a playback_reporting.db file");
    const rows = upload
      .query<ReportingRow, []>(
        "SELECT DateCreated, UserId, ItemId, ItemType, ItemName, ClientName, DeviceName, PlayDuration FROM PlaybackActivity",
      )
      .iterate();
    for (const row of rows) {
      if (String(row.UserId).replaceAll("-", "").toLowerCase() !== mine) {
        skip(report, "otherPeople");
        continue;
      }
      if (row.ItemType !== "Audio") {
        skip(report, "notMusic");
        continue;
      }
      const clock = typeof row.DateCreated === "string" ? row.DateCreated.match(LOCAL_TIME) : null;
      const id = text(row.ItemId)?.replaceAll("-", "").toLowerCase();
      const name = text(row.ItemName);
      if (!clock || !id || !name) {
        report.unreadable++;
        continue;
      }
      const [y, mo, d, h, mi, s] = clock.slice(1, 7).map(Number) as [number, number, number, number, number, number];
      const local = Date.UTC(y, mo - 1, d, h, mi, s, Math.floor(Number(`0.${clock[7] ?? 0}`) * 1000));
      const { time, exact } = localToUtc(local, zone);
      if (!inRange(time)) {
        report.unreadable++;
        continue;
      }
      if (!exact) report.adjustedTimes++;
      const seconds = typeof row.PlayDuration === "number" && row.PlayDuration <= DAY_MS / 1000 ? row.PlayDuration : -1;
      const start = time - REPORTING_DELAY_MS;
      plays.push({
        // The original clock reading, so importing again with a corrected timezone is recognised.
        feed: "jellyfin-reporting", sourceId: `${row.DateCreated}|${id}`,
        item: { id, ...parseReportedName(name), albumArtist: null, durationMs: null, path: null, mbid: null, isrc: null },
        startLo: start, startHi: start, endedAt: seconds >= 0 ? start + seconds * 1000 : null, describedAt: WEAKEST_DESCRIPTION,
        // The plugin sometimes records a negative or absurd length. That says nothing about how long it played.
        playedMs: seconds >= 0 ? seconds * 1000 : null,
        client: text(row.ClientName), device: text(row.DeviceName),
      });
    }
  } catch (error) {
    if ((error as Error).name === "SQLiteError") throw new Invalid("This is not a readable playback_reporting.db file");
    throw error;
  } finally {
    upload.close();
  }
  return save(db, "jellyfin", { personId: account.person_id, accountId: account.id }, plays, report);
}
