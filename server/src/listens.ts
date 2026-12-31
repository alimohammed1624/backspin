import type { Database } from "bun:sqlite";
import { cluster, type Item } from "./match.ts";

export interface Observation {
  id: number;
  item_id: number;
  feed: string;
  source_id: string;
  start_lo: number;
  start_hi: number;
  played_ms: number | null;
}

/** Most precise first. This source supplies the time and played duration of a listen. */
const FEED_ORDER = ["jellyfin-live", "navidrome-live", "spotify", "jellyfin-reporting", "navidrome-history"];
const rank = (feed: string) => (FEED_ORDER.indexOf(feed) + 1 || FEED_ORDER.length + 1);

/** Allows for clock differences and late reports. */
const START_TOLERANCE_MS = 60_000;

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const inTimeOrder = (a: Observation, b: Observation) =>
  a.start_hi - b.start_hi || a.start_lo - b.start_lo || compareText(a.source_id, b.source_id);

/** Null when the two cannot be the same play, otherwise how far apart they are. */
function distance(a: Observation, b: Observation): number | null {
  const gap = Math.max(a.start_lo - b.start_hi, b.start_lo - a.start_hi, 0);
  if (gap > START_TOLERANCE_MS) return null;
  return Math.min(Math.abs(a.start_lo - b.start_lo), Math.abs(a.start_hi - b.start_hi));
}

/** Pairs two time-ordered lists without crossing: most pairs first, then the closest ones. */
function align(left: Observation[], right: Observation[]): [number, number][] {
  const width = right.length + 1;
  const pairs = new Int32Array((left.length + 1) * width);
  const cost = new Float64Array(pairs.length);
  const better = (n: number, c: number, at: number) => n > pairs[at]! || (n === pairs[at]! && c < cost[at]!);
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      const at = i * width + j;
      const [down, across, both] = [at + width, at + 1, at + width + 1];
      const from = better(pairs[across]!, cost[across]!, down) ? across : down;
      pairs[at] = pairs[from]!;
      cost[at] = cost[from]!;
      const d = distance(left[i]!, right[j]!);
      if (d !== null && better(pairs[both]! + 1, cost[both]! + d, at)) {
        pairs[at] = pairs[both]! + 1;
        cost[at] = cost[both]! + d;
      }
    }
  }
  const result: [number, number][] = [];
  for (let i = 0, j = 0; i < left.length && j < right.length; ) {
    const at = i * width + j;
    const d = distance(left[i]!, right[j]!);
    const both = at + width + 1;
    if (d !== null && pairs[at] === pairs[both]! + 1 && cost[at] === cost[both]! + d) result.push([i++, j++]);
    else if (pairs[at] === pairs[at + width] && cost[at] === cost[at + width]) i++;
    else j++;
  }
  return result;
}

/** Splits observations of one track into groups, one group per real play. */
export function groupPlays(observations: Observation[]): Observation[][] {
  const result: Observation[][] = [];
  const sorted = [...observations].sort((a, b) => a.start_lo - b.start_lo);
  let nearby: Observation[] = [];
  let reach = -Infinity;
  const finish = () => {
    const feeds = Map.groupBy(nearby, (o) => o.feed);
    let plays: Observation[][] = [];
    for (const feed of [...feeds.keys()].sort((a, b) => rank(a) - rank(b) || compareText(a, b))) {
      const incoming = feeds.get(feed)!.sort(inTimeOrder);
      const taken = new Set<number>();
      for (const [i, j] of align(plays.map((p) => p[0]!), incoming)) {
        plays[i]!.push(incoming[j]!);
        taken.add(j);
      }
      plays = [...plays, ...incoming.filter((_, j) => !taken.has(j)).map((o) => [o])];
      plays.sort((a, b) => inTimeOrder(a[0]!, b[0]!));
    }
    result.push(...plays);
  };
  for (const o of sorted) {
    if (nearby.length && o.start_lo > reach + START_TOLERANCE_MS) {
      finish();
      nearby = [];
      reach = -Infinity;
    }
    nearby.push(o);
    reach = Math.max(reach, o.start_hi);
  }
  if (nearby.length) finish();
  return result;
}

export function countsAsListen(playedMs: number | null, durationMs: number | null): boolean {
  if (playedMs === null || playedMs >= 30_000) return true;
  return durationMs !== null && durationMs < 60_000 && playedMs >= durationMs / 2;
}

type TimedObservation = Observation & { duration_ms: number | null };

export function rebuildListens(db: Database, personId: number, trackIds: Iterable<number>) {
  const select = db.query<TimedObservation, [number, number]>(
    // CROSS JOIN fixes the order: track first. SQLite would otherwise read the person's whole history.
    `SELECT o.id, o.item_id, o.feed, o.source_id, o.start_lo, o.start_hi, o.played_ms, i.duration_ms
     FROM items i CROSS JOIN observations o ON o.item_id = i.id AND o.person_id = ?1 WHERE i.track_id = ?2`,
  );
  const trackDuration = db.query<{ d: number | null }, [number]>(
    "SELECT duration_ms d FROM items WHERE track_id = ? AND duration_ms IS NOT NULL ORDER BY id LIMIT 1",
  );
  const clear = db.query("DELETE FROM listens WHERE person_id = ? AND track_id = ?");
  const insert = db.query(
    `INSERT INTO listens (person_id, track_id, item_id, started_at, played_ms, estimated, counted, feeds)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const trackId of new Set(trackIds)) {
    clear.run(personId, trackId);
    const observations = select.all(personId, trackId);
    if (!observations.length) continue;
    const fallback = trackDuration.get(trackId)?.d ?? null;
    for (const play of groupPlays(observations) as TimedObservation[][]) {
      const main = play[0]!;
      const duration = main.duration_ms ?? fallback;
      const measured = play.find((o) => o.played_ms !== null)?.played_ms ?? null;
      const played = measured !== null && duration !== null ? Math.min(measured, duration) : measured;
      insert.run(
        personId, trackId, main.item_id, main.start_hi, played ?? duration, measured === null ? 1 : 0,
        countsAsListen(played, duration) ? 1 : 0, play.map((o) => o.feed).sort().join(","),
      );
    }
  }
}

/** Regroups all items, then rebuilds the listens of every track whose group changed. */
export function rematch(db: Database) {
  const items = db
    .query<Item & { track_id: number | null; uncertain: number }, []>("SELECT * FROM items ORDER BY id")
    .all();
  const { track, uncertain } = cluster(items);
  const update = db.query("UPDATE items SET track_id = ?, uncertain = ? WHERE id = ?");
  const people = db.query<{ person_id: number }, [number]>("SELECT DISTINCT person_id FROM observations WHERE item_id = ?");
  const affected = new Map<number, Set<number>>();
  for (const item of items) {
    const next = track.get(item.id)!;
    const unsure = uncertain.has(item.id) ? 1 : 0;
    if (item.track_id === next && item.uncertain === unsure) continue;
    update.run(next, unsure, item.id);
    if (item.track_id === next) continue;
    for (const { person_id } of people.all(item.id)) {
      const tracks = affected.get(person_id) ?? new Set<number>();
      if (item.track_id !== null) tracks.add(item.track_id);
      affected.set(person_id, tracks.add(next));
    }
  }
  for (const [personId, tracks] of affected) rebuildListens(db, personId, tracks);
}
