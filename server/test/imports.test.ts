import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { openDatabase } from "../src/db.ts";
import { importPlaybackReporting, importSpotify, parseReportedName } from "../src/imports.ts";
import { ingest } from "../src/ingest.ts";
import { localToUtc } from "../src/localtime.ts";
import { type Account, accountForLogin } from "../src/people.ts";

const USER = "3c420392774e42adaf4365ec0e4ff01e";
const ITEM = "ee468c8d4f92e5eb1ff17a092aa076d7";
let db: Database;
let account: Account;
beforeEach(() => {
  db = openDatabase(":memory:");
  account = accountForLogin(db, "jellyfin", { id: USER, name: "sam" });
});
const listens = () => db.query("SELECT * FROM listens ORDER BY started_at").all() as any[];

const spotify = (over: object = {}) => ({
  ts: "2024-03-01T10:03:20Z", ms_played: 200_000, ip_addr: "203.0.113.9", conn_country: "XX",
  master_metadata_track_name: "Song", master_metadata_album_artist_name: "Band", master_metadata_album_album_name: "Album",
  spotify_track_uri: "spotify:track:1", episode_name: null, spotify_episode_uri: null, ...over,
});
const file = (value: unknown) => strToU8(JSON.stringify(value));

test("Spotify ZIP: plays are added once, other kinds are counted, private fields are dropped", () => {
  const zip = zipSync({
    "Spotify Extended Streaming History/Streaming_History_Audio_2024_0.json": file([
      spotify(), spotify(), spotify({ ts: "2024-03-01T11:00:00Z", ms_played: 5000 }),
      spotify({ spotify_track_uri: null, master_metadata_track_name: null, spotify_episode_uri: "spotify:episode:1" }),
      spotify({ spotify_track_uri: null, master_metadata_track_name: null, audiobook_uri: "spotify:show:1" }),
      spotify({ master_metadata_track_name: null }), spotify({ ts: "never" }), null,
    ]),
    "Spotify Extended Streaming History/Streaming_History_Video_2024.json": file([spotify()]),
    "Spotify Extended Streaming History/ReadMe.pdf": strToU8("%PDF"),
  });
  expect(importSpotify(db, account.person_id, zip)).toEqual({
    added: 2, known: 1, moved: 0, skipped: { podcasts: 1, audiobooks: 1, removedTracks: 1, videos: 1 }, unreadable: 2, adjustedTimes: 0, maybeIncomplete: false,
  });
  expect(importSpotify(db, account.person_id, zip).added).toBe(0);
  expect(listens().map((l) => [l.started_at, l.counted])).toEqual([[Date.UTC(2024, 2, 1, 10), 1], [Date.UTC(2024, 2, 1, 10, 59, 55), 0]]);
  expect(JSON.stringify(db.query("SELECT * FROM observations").all())).not.toContain("203.0.113.9");
});

test("a video file chosen on its own is still not music", () => {
  const report = importSpotify(db, account.person_id, file([spotify()]), "Streaming_History_Video_2024.json");
  expect([report.added, report.skipped]).toEqual([0, { videos: 1 }]);
});

test("Spotify: wrong and damaged files are explained and change nothing", () => {
  const bad = (data: Uint8Array) => () => importSpotify(db, account.person_id, data);
  expect(bad(file([{ endTime: "2024-01-01 10:00", artistName: "A", trackName: "B", msPlayed: 1 }]))).toThrow("short account export");
  expect(bad(strToU8("hello"))).toThrow("not a Spotify");
  expect(bad(file({ a: 1 }))).toThrow("No Spotify Extended");
  expect(bad(strToU8("PK\x03\x04 broken"))).toThrow();
  expect(bad(zipSync({ "a.json": file([spotify()]), "b.json": strToU8("[{") }))).toThrow("Nothing was imported");
  expect(listens()).toHaveLength(0);
});

function reporting(rows: unknown[][]): Uint8Array {
  const source = new Database(":memory:");
  source.run(
    "CREATE TABLE PlaybackActivity (DateCreated DATETIME NOT NULL, UserId TEXT, ItemId TEXT, ItemType TEXT, ItemName TEXT, PlaybackMethod TEXT, ClientName TEXT, DeviceName TEXT, PlayDuration INT)",
  );
  for (const row of rows) source.query("INSERT INTO PlaybackActivity VALUES (?,?,?,?,?,?,?,?,?)").run(...(row as any[]));
  return source.serialize();
}
const row = (over: Partial<Record<number, unknown>> = {}) =>
  Object.assign(["2026-07-01 12:00:20.0000000", USER, ITEM, "Audio", "Band - Song (Album)", "DirectPlay", "Web", "Laptop", 180], over) as unknown[];

test("Playback Reporting: local time, own music only, odd lengths", () => {
  const data = reporting([
    row(), row({ 0: "2026-07-01 13:00:20", 8: 1e15 }), row({ 0: "2026-07-01 14:00:20", 8: 3 }),
    row({ 1: "someone" }), row({ 3: "Movie" }), row({ 0: "yesterday" }), row({ 0: "2026-10-25 02:30:00" }),
  ]);
  const report = importPlaybackReporting(db, account, data, "Europe/Berlin");
  expect(report).toEqual({ added: 4, known: 0, moved: 0, skipped: { otherPeople: 1, notMusic: 1 }, unreadable: 1, adjustedTimes: 1, maybeIncomplete: false });
  expect(listens().map((l) => [l.started_at, l.estimated, l.counted]).slice(0, 3)).toEqual([
    [Date.UTC(2026, 6, 1, 10), 0, 1], [Date.UTC(2026, 6, 1, 11), 1, 1], [Date.UTC(2026, 6, 1, 12), 0, 0],
  ]);
  expect(importPlaybackReporting(db, account, data, "Europe/Berlin").added).toBe(0);
  // Berlin was a mistake. The same file again, with the right timezone, puts it right.
  const again = importPlaybackReporting(db, account, data, "UTC");
  expect([again.added, again.moved, again.known]).toEqual([0, 4, 0]);
  expect(listens()[0].started_at).toBe(Date.UTC(2026, 6, 1, 12));
  expect(listens()).toHaveLength(4);
  expect(() => importPlaybackReporting(db, account, strToU8("nope"), "UTC")).toThrow("not a playback_reporting.db");
  expect(() => importPlaybackReporting(db, account, new Database(":memory:").serialize(), "UTC")).toThrow();
});

test("a view posing as the table is refused, not run", () => {
  const trap = new Database(":memory:");
  trap.run("CREATE VIEW PlaybackActivity AS WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT x DateCreated, x UserId, x ItemId, x ItemType, x ItemName, x ClientName, x DeviceName, x PlayDuration FROM n");
  expect(() => importPlaybackReporting(db, account, trap.serialize(), "UTC")).toThrow("not a playback_reporting.db");
  const slow = new Database(":memory:");
  slow.run("CREATE TABLE PlaybackActivity (DateCreated TEXT, UserId TEXT, ItemId TEXT, ItemType TEXT, ItemName TEXT, ClientName TEXT, DeviceName TEXT AS (hex(zeroblob(100000000))), PlayDuration INT)");
  expect(() => importPlaybackReporting(db, account, slow.serialize(), "UTC")).toThrow("not a playback_reporting.db");
});

test("a live play and its Playback Reporting row are one listen, and good tags are kept", () => {
  const start = Date.UTC(2026, 6, 1, 10);
  const dashed = ITEM.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
  ingest(db, "jellyfin", { plays: [{ feed: "live", id: "1", user: { id: USER, name: "sam" }, startedAt: start, endedAt: start + 170_000, playedMs: 170_000,
    item: { id: dashed, title: "Song (Real)", artist: "Band", durationMs: 180_000 } }] });
  importPlaybackReporting(db, account, reporting([row()]), "Europe/Berlin");
  expect(listens().map((l) => [l.feeds, l.played_ms])).toEqual([["jellyfin-live,jellyfin-reporting", 170_000]]);
  expect(db.query("SELECT title FROM items").all()).toEqual([{ title: "Song (Real)" }]);
});

test("reported names split into artist, title and album", () => {
  const split = (name: string) => Object.values(parseReportedName(name));
  expect(split("Tyler & The Keys - Night Bus feat. Paper Lanterns (Greatest Hits)")).toEqual(["Night Bus feat. Paper Lanterns", "Tyler & The Keys", "Greatest Hits"]);
  expect(split("Band - Song (Live) (Album (Deluxe))")).toEqual(["Song (Live)", "Band", "Album (Deluxe)"]);
  expect(split("Just a title")).toEqual(["Just a title", "Unknown artist", null]);
  expect(split("Not Known - Song (Not Known)")).toEqual(["Song", "Unknown artist", null]);
});

test("clock changes resolve predictably", () => {
  const at = (h: number, month: number, day: number) => localToUtc(Date.UTC(2026, month, day, h, 30), "Europe/Berlin");
  expect(at(2, 9, 25)).toEqual({ time: Date.UTC(2026, 9, 25, 0, 30), exact: false });
  expect(at(3, 9, 25)).toEqual({ time: Date.UTC(2026, 9, 25, 2, 30), exact: true });
  expect(at(2, 2, 29)).toEqual({ time: Date.UTC(2026, 2, 29, 1, 30), exact: false });
  expect(localToUtc(Date.UTC(2026, 0, 1, 5, 30), "Asia/Kolkata")).toEqual({ time: Date.UTC(2026, 0, 1), exact: true });
});
