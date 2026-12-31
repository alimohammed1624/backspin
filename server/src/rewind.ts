import type { Database } from "bun:sqlite";
import { clockIn, startOfDay } from "./localtime.ts";
import { artistKey, normalize } from "./normalize.ts";

export interface Period {
  /** First and last day, both included, as YYYY-MM-DD. */
  from: string;
  to: string;
  /** The same as moments. `end` is not included. */
  start: number;
  end: number;
  zone: string;
}

export interface Ranked {
  name: string;
  /** Who made it, for albums and tracks. */
  by: string | null;
  listens: number;
  playedMs: number;
}
type Dated<T> = T & { from: string; to: string };

export interface Rewind {
  from: string;
  to: string;
  days: number;
  /** First day with any known play. Null when there is no history at all. */
  knownSince: string | null;
  totals: { listens: number; playedMs: number; estimated: number; untimed: number; skips: number; artists: number; tracks: number };
  top: { artists: Ranked[]; albums: Ranked[]; tracks: Ranked[] };
  /** Listens by groove and hour of the day. The first groove is the earliest. */
  record: { unit: "day" | "week" | "month" | "year"; grooves: { from: string; hours: number[] }[] };
  /** Everything below is left out when there is too little to go on. */
  previous?: Dated<{ listens: number; playedMs: number; risers: Change[]; fallers: Change[] }>;
  discoveries?: { artists: number; tracks: number; favourites: { name: string; on: string; listens: number }[] };
  comebacks?: { name: string; awayDays: number; on: string; listens: number }[];
  obsessions?: Dated<{ name: string; by: string; listens: number }>[];
  eras?: Dated<{ name: string; listens: number; share: number }>[];
  busiestDay?: { on: string; listens: number; playedMs: number };
}
export interface Change {
  name: string;
  before: number;
  now: number;
}

const DAY_MS = 86_400_000;
const TOP = 10;
/** Before this much history, everything would look new. */
const HISTORY_NEEDED_DAYS = 30;
const COMEBACK_DAYS = 180;

interface Track {
  title: string;
  artist: string;
  artistKey: string;
  album: string | null;
  albumKey: string | null;
  albumBy: string;
}

/** How each track is shown: as a music server describes it if one does, otherwise as an import did. */
function describeTracks(db: Database, personId: number): { tracks: Map<number, Track>; names: Map<string, string> } {
  const rows = db
    .query<{ track_id: number; title: string; artist: string; album_artist: string | null; album: string | null }, [number]>(
      `SELECT i.track_id, i.title, i.artist, i.album_artist, i.album FROM items i
       WHERE i.track_id IN (SELECT track_id FROM listens WHERE person_id = ?)
       ORDER BY i.track_id, i.described_at = 0, i.album IS NULL, i.source, i.external_id`,
    )
    .all(personId);
  const tracks = new Map<number, Track>();
  // One spelling per artist, the first one seen.
  const names = new Map<string, string>();
  for (const r of rows) {
    if (tracks.has(r.track_id)) continue;
    // "Band; Guest" counts for the band.
    const main = r.artist.split(/\s*;\s*|\s+•\s+/)[0]!;
    const key = artistKey(r.artist);
    const albumBy = r.album_artist ?? main;
    tracks.set(r.track_id, {
      title: r.title, artist: r.artist.replace(/\s*;\s*|\s+•\s+/g, ", "), artistKey: key ?? "", album: r.album,
      albumKey: r.album && JSON.stringify([normalize(r.album), artistKey(albumBy)]), albumBy,
    });
    if (key && !names.has(key)) names.set(key, main);
  }
  return { tracks, names };
}

interface Tally {
  listens: number;
  playedMs: number;
}
class Count<K> extends Map<K, Tally> {
  add(key: K, playedMs: number) {
    const tally = this.get(key);
    if (tally) {
      tally.listens++;
      tally.playedMs += playedMs;
    } else this.set(key, { listens: 1, playedMs });
  }
  /** Most listens first, then longest, then by name so that ties do not move around. */
  top(limit: number, name: (key: K) => { name: string; by: string | null }): Ranked[] {
    return [...this]
      .map(([key, tally]) => ({ ...name(key), ...tally }))
      .sort((a, b) => b.listens - a.listens || b.playedMs - a.playedMs || (a.name < b.name ? -1 : 1))
      .slice(0, limit);
  }
}

const iso = (local: number) => new Date(local).toISOString().slice(0, 10);
const monthAfter = (month: string) => {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, number, 1)).toISOString().slice(0, 7);
};

export function rewind(db: Database, personId: number, period: Period): Rewind {
  const { start, end, zone } = period;
  const clock = clockIn(zone);
  const day = (time: number) => iso(clock(time));
  const { tracks, names } = describeTracks(db, personId);
  const all = db
    .query<{ track: number; at: number; played: number | null; estimated: number; counted: number }, [number]>(
      `SELECT track_id track, started_at at, played_ms played, estimated, counted FROM listens
       WHERE person_id = ? ORDER BY started_at, id`,
    )
    .all(personId);
  const listens = all.filter((l) => l.counted);
  const inside = listens.filter((l) => l.at >= start && l.at < end);
  const known = all[0]?.at ?? null;
  const [firstDay, lastDay] = [Date.parse(period.from), Date.parse(period.to)];
  const days = Math.round((lastDay - firstDay) / DAY_MS) + 1;

  const [artists, albums, songs, perDay] = [new Count<string>(), new Count<string>(), new Count<number>(), new Count<string>()];
  const albumNames = new Map<string, { name: string; by: string }>();
  let playedMs = 0;
  for (const l of inside) {
    const track = tracks.get(l.track)!;
    const played = l.played ?? 0;
    playedMs += played;
    if (track.artistKey) artists.add(track.artistKey, played);
    if (track.albumKey) {
      albums.add(track.albumKey, played);
      if (!albumNames.has(track.albumKey)) albumNames.set(track.albumKey, { name: track.album!, by: track.albumBy });
    }
    songs.add(l.track, played);
    perDay.add(day(l.at), played);
  }
  const artistName = (key: string) => names.get(key) ?? key;

  const result: Rewind = {
    from: period.from, to: period.to, days, knownSince: known === null ? null : day(known),
    totals: {
      listens: inside.length, playedMs, estimated: inside.filter((l) => l.estimated && l.played !== null).length,
      untimed: inside.filter((l) => l.played === null).length,
      skips: all.reduce((n, l) => n + (l.counted || l.at < start || l.at >= end ? 0 : 1), 0),
      artists: artists.size, tracks: songs.size,
    },
    top: {
      artists: artists.top(TOP, (key) => ({ name: artistName(key), by: null })),
      albums: albums.top(TOP, (key) => albumNames.get(key)!),
      tracks: songs.top(TOP, (id) => ({ name: tracks.get(id)!.title, by: tracks.get(id)!.artist })),
    },
    record: pressRecord(inside.map((l) => clock(l.at)), firstDay, days),
  };
  if (!inside.length || known === null) return result;

  const [busiest] = perDay.top(1, (on) => ({ name: on, by: null }));
  if (days >= 7 && busiest!.listens >= 5) result.busiestDay = { on: busiest!.name, listens: busiest!.listens, playedMs: busiest!.playedMs };

  // --- Against the period of equal length just before
  const before = { from: iso(firstDay - days * DAY_MS), to: iso(firstDay - DAY_MS) };
  const beforeStart = startOfDay(before.from, zone)!;
  const earlier = listens.filter((l) => l.at >= beforeStart && l.at < start);
  if (known <= beforeStart && earlier.length >= 10 && inside.length >= 10) {
    const then = new Count<string>();
    for (const l of earlier) if (tracks.get(l.track)!.artistKey) then.add(tracks.get(l.track)!.artistKey, 0);
    const changes = [...new Set([...then.keys(), ...artists.keys()])]
      .map((key) => ({ name: artistName(key), before: then.get(key)?.listens ?? 0, now: artists.get(key)?.listens ?? 0 }))
      .filter((c) => Math.abs(c.now - c.before) >= 3)
      .sort((a, b) => b.now - b.before - (a.now - a.before) || (a.name < b.name ? -1 : 1));
    result.previous = {
      ...before, listens: earlier.length, playedMs: earlier.reduce((sum, l) => sum + (l.played ?? 0), 0),
      risers: changes.filter((c) => c.now > c.before).slice(0, 3),
      fallers: changes.filter((c) => c.now < c.before).reverse().slice(0, 3),
    };
  }

  // --- New and returning artists
  if (day(known) <= iso(firstDay - HISTORY_NEEDED_DAYS * DAY_MS)) {
    const earlierTracks = new Set<number>();
    const last = new Map<string, { at: number; listens: number }>();
    const isNew = new Map<string, number>();
    const back = new Map<string, { away: number; at: number; listens: number }>();
    for (const l of listens) {
      if (l.at >= end) break;
      const key = tracks.get(l.track)!.artistKey;
      if (l.at < start) earlierTracks.add(l.track);
      if (!key) continue;
      const seen = last.get(key);
      if (l.at >= start) {
        if (!seen) isNew.set(key, l.at);
        const returned = back.get(key);
        if (returned) returned.listens++;
        else if (seen && seen.listens >= 5 && l.at - seen.at >= COMEBACK_DAYS * DAY_MS) {
          back.set(key, { away: l.at - seen.at, at: l.at, listens: 1 });
        }
      }
      last.set(key, { at: l.at, listens: (seen?.listens ?? 0) + 1 });
    }
    const favourites = [...isNew]
      .map(([key, at]) => ({ name: artistName(key), on: day(at), listens: artists.get(key)!.listens }))
      .filter((a) => a.listens >= 3)
      .sort((a, b) => b.listens - a.listens || (a.name < b.name ? -1 : 1))
      .slice(0, 5);
    const newTracks = [...songs.keys()].filter((id) => !earlierTracks.has(id)).length;
    if (isNew.size || newTracks) result.discoveries = { artists: isNew.size, tracks: newTracks, favourites };
    const comebacks = [...back]
      .filter(([, b]) => b.listens >= 3)
      .sort((a, b) => b[1].listens - a[1].listens || b[1].away - a[1].away)
      .slice(0, 3)
      .map(([key, b]) => ({ name: artistName(key), awayDays: Math.floor(b.away / DAY_MS), on: day(b.at), listens: b.listens }));
    if (comebacks.length) result.comebacks = comebacks;
  }

  // --- One track again and again within a week
  const times = Map.groupBy(inside, (l) => l.track);
  const obsessions = [...times]
    .map(([id, plays]) => {
      let best = { listens: 0, from: 0, to: 0 };
      for (let a = 0, b = 0; b < plays.length; b++) {
        while (plays[b]!.at - plays[a]!.at > 7 * DAY_MS) a++;
        if (b - a + 1 > best.listens) best = { listens: b - a + 1, from: plays[a]!.at, to: plays[b]!.at };
      }
      return { name: tracks.get(id)!.title, by: tracks.get(id)!.artist, listens: best.listens, from: day(best.from), to: day(best.to) };
    })
    .filter((o) => o.listens >= 7)
    .sort((a, b) => b.listens - a.listens || (a.name < b.name ? -1 : 1))
    .slice(0, 3);
  if (obsessions.length) result.obsessions = obsessions;

  // --- Stretches of months that belonged to one artist
  if (days >= 180 && inside.length >= 100) {
    const months = Map.groupBy(inside, (l) => day(l.at).slice(0, 7));
    const eras: { key: string; from: number; to: number; listens: number; total: number; month: string }[] = [];
    for (const [month, plays] of months) {
      const share = new Count<string>();
      for (const l of plays) if (tracks.get(l.track)!.artistKey) share.add(tracks.get(l.track)!.artistKey, 0);
      const [lead] = [...share].sort((a, b) => b[1].listens - a[1].listens || (a[0] < b[0] ? -1 : 1));
      if (!lead || lead[1].listens < 8 || lead[1].listens / plays.length < 0.2) continue;
      const own = plays.filter((l) => tracks.get(l.track)!.artistKey === lead[0]);
      const [from, to] = [own[0]!.at, own.at(-1)!.at];
      const era = eras.at(-1);
      if (era && era.key === lead[0] && monthAfter(era.month) === month) {
        Object.assign(era, { to, month, listens: era.listens + lead[1].listens, total: era.total + plays.length });
      } else eras.push({ key: lead[0], from, to, listens: lead[1].listens, total: plays.length, month });
    }
    if (eras.length) {
      result.eras = eras
        .sort((a, b) => b.listens - a.listens)
        .slice(0, 6)
        .sort((a, b) => a.from - b.from)
        .map((e) => ({ name: artistName(e.key), from: day(e.from), to: day(e.to), listens: e.listens, share: e.listens / e.total }));
    }
  }
  return result;
}

/** Counts listens per groove and hour. Longer periods get wider grooves, so the record stays readable. */
function pressRecord(times: number[], firstDay: number, days: number): Rewind["record"] {
  const unit = days <= 35 ? "day" : days <= 380 ? "week" : days <= 366 * 5 ? "month" : "year";
  const first = new Date(firstDay);
  const index = (local: number) => {
    const n = Math.floor((local - firstDay) / DAY_MS);
    if (unit === "day") return n;
    if (unit === "week") return Math.floor(n / 7);
    const date = new Date(local);
    const years = date.getUTCFullYear() - first.getUTCFullYear();
    return unit === "year" ? years : years * 12 + date.getUTCMonth() - first.getUTCMonth();
  };
  const startOf = (n: number) => {
    if (unit === "day" || unit === "week") return firstDay + n * DAY_MS * (unit === "week" ? 7 : 1);
    const at = unit === "year" ? Date.UTC(first.getUTCFullYear() + n, 0, 1) : Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + n, 1);
    return Math.max(at, firstDay);
  };
  const count = index(firstDay + (days - 1) * DAY_MS) + 1;
  const grooves = Array.from({ length: count }, (_, n) => ({ from: iso(startOf(n)), hours: new Array<number>(24).fill(0) }));
  // A clock set back at midnight repeats part of the day before the first one.
  for (const local of times) grooves[Math.min(Math.max(index(local), 0), count - 1)]!.hours[new Date(local).getUTCHours()]!++;
  return { unit, grooves };
}
