import type { Database } from "bun:sqlite";
import { pick, readCandidates, wanted } from "./library.ts";
import type { Account } from "./people.ts";
import type { Period } from "./rewind.ts";
import type { Answer, Workbench } from "./work.ts";

export const PLAYLIST_LENGTH = 50;

interface Row {
  id: number;
  account_id: number;
  name: string;
  external_id: string | null;
  state: "looking" | "saving" | "done" | "failed";
  error: string | null;
  tracks: string;
  missing: string;
  saved: number;
}
export interface PlaylistState {
  id: number;
  name: string;
  state: Row["state"];
  error: string | null;
  saved: number;
  missing: { title: string; artist: string }[];
}

/** Remembered by item: an item stays, while its track may merge with another one meanwhile. */
const tracksOf = (db: Database, items: number[]) =>
  items.map((id) => db.query<{ track_id: number }, [number]>("SELECT track_id FROM items WHERE id = ?").get(id)!.track_id);

const byId = (db: Database, id: number) => db.query<Row, [number]>("SELECT * FROM playlists WHERE id = ?").get(id);
const accountOf = (db: Database, row: Row) => db.query<Account, [number]>("SELECT * FROM accounts WHERE id = ?").get(row.account_id)!;

const show = (row: Row): PlaylistState => ({
  id: row.id, name: row.name, state: row.state, error: row.error, saved: row.saved, missing: JSON.parse(row.missing),
});

export function playlistState(db: Database, personId: number, id: number): PlaylistState | null {
  const row = db
    .query<Row, [number, number]>("SELECT p.* FROM playlists p JOIN accounts a ON a.id = p.account_id WHERE p.id = ? AND a.person_id = ?")
    .get(id, personId);
  return row && show(row);
}

/** The most played tracks of a period, or null if nothing was played. Asks the plugin to find them first. */
export function savePlaylist(db: Database, workbench: Workbench, account: Account, period: Period, name: string): PlaylistState | null {
  const tracks = db
    .query<{ item_id: number }, [number, number, number, number]>(
      `SELECT min(item_id) item_id FROM listens WHERE person_id = ? AND counted AND started_at >= ? AND started_at < ?
       GROUP BY track_id ORDER BY count(*) DESC, sum(played_ms) DESC, min(started_at) LIMIT ?`,
    )
    .all(account.person_id, period.start, period.end, PLAYLIST_LENGTH)
    .map((t) => t.item_id);
  if (!tracks.length) return null;
  const { id } = db
    .query<{ id: number }, [number, string, string, string, string, number]>(
      `INSERT INTO playlists (account_id, from_day, to_day, name, tracks, state, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 'looking', ?6)
       ON CONFLICT (account_id, from_day, to_day) DO UPDATE SET name = ?4, tracks = ?5, state = 'looking', error = NULL, updated_at = ?6
       RETURNING id`,
    )
    .all(account.id, period.from, period.to, name, JSON.stringify(tracks), Date.now())[0]!;
  workbench.add(account, "playlist-find", id, { tracks: wanted(db, tracksOf(db, tracks), account.server) });
  return show(byId(db, id)!);
}

export function handlePlaylists(workbench: Workbench) {
  const settle = (db: Database, id: number, changes: Partial<Row>) => {
    const row = { ...byId(db, id)!, ...changes };
    db.query("UPDATE playlists SET state = ?, error = ?, external_id = ?, missing = ?, saved = ?, updated_at = ? WHERE id = ?").run(
      row.state, row.error, row.external_id, row.missing, row.saved, Date.now(), id,
    );
  };

  workbench.on("playlist-find", (db, id, answer: Answer) => {
    const row = byId(db, id)!;
    if (answer.error) return settle(db, id, { state: "failed", error: answer.error });
    const account = accountOf(db, row);
    const tracks = tracksOf(db, JSON.parse(row.tracks));
    const candidates = readCandidates(account.server, answer.result.found, tracks.length);
    // Two tracks may turn out to be one file there.
    const songs = new Map<string, PlaylistState["missing"][number]>();
    const missing: PlaylistState["missing"] = [];
    const wantedTracks = wanted(db, tracks, account.server);
    tracks.forEach((trackId, n) => {
      const song = pick(db, trackId, account.server, candidates[n]!);
      const name = { title: wantedTracks[n]!.title, artist: wantedTracks[n]!.artist };
      if (song) songs.set(song, name);
      else missing.push(name);
    });
    if (!songs.size) return settle(db, id, { state: "failed", error: "None of these tracks are on that server", missing: JSON.stringify(missing) });
    settle(db, id, { state: "saving", missing: JSON.stringify(missing), saved: songs.size });
    workbench.add(account, "playlist-save", id, { playlistId: row.external_id, name: row.name, songs: [...songs.keys()], names: [...songs.values()] });
  });

  workbench.on("playlist-save", (db, id, answer: Answer) => {
    const external = answer.result.playlistId;
    if (answer.error || typeof external !== "string") return settle(db, id, { state: "failed", error: answer.error ?? "The plugin sent an unexpected answer" });
    // Songs the server left out after all, such as ones whose file is gone.
    const { songs, names } = answer.asked as { songs: string[]; names: PlaylistState["missing"] };
    const there = Array.isArray(answer.result.songs) ? new Set(answer.result.songs) : null;
    const leftOut = there ? names.filter((_, n) => !there.has(songs[n])) : [];
    const missing = [...JSON.parse(byId(db, id)!.missing), ...leftOut];
    settle(db, id, { state: "done", error: null, external_id: external, missing: JSON.stringify(missing), saved: songs.length - leftOut.length });
  });
}
