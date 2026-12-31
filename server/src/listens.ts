import type { Database } from "bun:sqlite";
import { cluster, isEndingKey, type Item, matchKeys, MAX_SAME_ENDING } from "./match.ts";

export interface Observation {
  id: number;
  item_id: number;
  feed: string;
  source_id: string;
  start_lo: number;
  start_hi: number;
  ended_at: number | null;
  played_ms: number | null;
}

/** Most precise first. This source supplies the time and played duration of a listen. */
const FEED_ORDER = ["jellyfin-live", "navidrome-live", "spotify", "jellyfin-reporting", "navidrome-history"];
const rank = (feed: string) => (FEED_ORDER.indexOf(feed) + 1 || FEED_ORDER.length + 1);

/** How far off a feed's times can be. Its own server's clock is close, a guess or another company's clock is not. */
const slack = (feed: string) => (feed.endsWith("-live") || feed === "navidrome-history" ? 10_000 : 60_000);
const MAX_SLACK_MS = 60_000;

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const inTimeOrder = (a: Observation, b: Observation) =>
  a.start_hi - b.start_hi || a.start_lo - b.start_lo || compareText(a.source_id, b.source_id);

/** Whether two measured plays ran at the same time. Clocks may differ a little, so half of the shorter one is enough. */
function ranTogether(a: Observation, b: Observation): boolean {
  const together = Math.min(a.ended_at!, b.ended_at!) - Math.max(a.start_lo, b.start_lo);
  const shorter = Math.min(a.ended_at! - a.start_lo, b.ended_at! - b.start_lo);
  return together >= shorter / 2;
}

/** Null when the two cannot be the same play, otherwise how far apart they are. */
function distance(a: Observation, b: Observation): number | null {
  const tolerance = Math.max(slack(a.feed), slack(b.feed));
  const [vague, exact] = a.start_lo < a.start_hi ? [a, b] : [b, a];
  if (vague.start_lo < vague.start_hi && exact.start_lo === exact.start_hi && exact.ended_at !== null) {
    // A time that may be the start or the stop fits anywhere within the play, pauses included.
    const time = vague.start_hi;
    if (time < exact.start_lo - tolerance || time > exact.ended_at + tolerance) return null;
    return Math.min(Math.abs(time - exact.start_lo), Math.abs(time - exact.ended_at));
  }
  if (a.ended_at !== null && b.ended_at !== null && tolerance < MAX_SLACK_MS) {
    return ranTogether(a, b) ? Math.abs(a.start_lo - b.start_lo) : null;
  }
  const gap = Math.max(a.start_lo - b.start_hi, b.start_lo - a.start_hi, 0);
  if (gap > tolerance) return null;
  return Math.min(Math.abs(a.start_lo - b.start_lo), Math.abs(a.start_hi - b.start_hi));
}

type Play = Observation[];

/** A play accepts an observation only if every report already in it agrees. */
function playDistance(play: Play, o: Observation): number | null {
  for (const member of play) if (distance(member, o) === null) return null;
  return distance(play[0]!, o);
}

/** First index from which `test` holds, for a test that never turns false again. */
function firstWhere(length: number, test: (index: number) => boolean): number {
  let [low, high] = [0, length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (test(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

const reachOf = (o: Observation) => Math.max(o.start_hi, o.ended_at ?? 0);

/**
 * Pairs two time-ordered lists without crossing: most pairs first, then the
 * closest ones. Each play only looks at observations near it in time, so memory
 * grows with the length of the list and not with its square.
 */
function align(left: Play[], right: Observation[]): [Play, Observation][] {
  const [m, n] = [left.length, right.length];
  if (!m || !n) return [];
  // Observations from `from[i]` up to `to[i]` may fit play i. Both only move forward.
  const earliest = Float64Array.from(right, (o) => o.start_lo);
  for (let j = n - 2; j >= 0; j--) earliest[j] = Math.min(earliest[j]!, earliest[j + 1]!);
  const latest = Float64Array.from(right, reachOf);
  for (let j = 1; j < n; j++) latest[j] = Math.max(latest[j]!, latest[j - 1]!);
  const from = left.map((p) => {
    const start = Math.min(...p.map((o) => o.start_lo)) - MAX_SLACK_MS;
    return firstWhere(n, (j) => latest[j]! >= start);
  });
  const to = left.map((p) => {
    const end = Math.max(...p.map(reachOf)) + MAX_SLACK_MS;
    return firstWhere(n, (j) => earliest[j]! > end);
  });
  for (let i = m - 2; i >= 0; i--) from[i] = Math.min(from[i]!, from[i + 1]!);
  for (let i = 1; i < m; i++) to[i] = Math.max(to[i]!, to[i - 1]!);

  // Row i covers columns from[i] to to[i]. Left of it nothing more can pair, right of it row i adds nothing.
  const rows: { pairs: Int32Array; cost: Float64Array }[] = new Array(m);
  const at = (i: number, j: number): [number, number] => {
    while (i < m && j > to[i]!) i++;
    if (i >= m) return [0, 0];
    const k = Math.max(j, from[i]!) - from[i]!;
    return [rows[i]!.pairs[k]!, rows[i]!.cost[k]!];
  };
  const better = (a: [number, number], b: [number, number]) => a[0] > b[0] || (a[0] === b[0] && a[1] < b[1]);
  const pairUp = (i: number, j: number): [number, number] | null => {
    const d = j < n ? playDistance(left[i]!, right[j]!) : null;
    if (d === null) return null;
    const [count, cost] = at(i + 1, j + 1);
    return [count + 1, cost + d];
  };
  for (let i = m - 1; i >= 0; i--) {
    const width = to[i]! - from[i]! + 1;
    rows[i] = { pairs: new Int32Array(width), cost: new Float64Array(width) };
    for (let j = to[i]!; j >= from[i]!; j--) {
      let top = at(i + 1, j);
      if (j < to[i]!) {
        const across = at(i, j + 1);
        if (better(across, top)) top = across;
      }
      const both = pairUp(i, j);
      if (both && better(both, top)) top = both;
      rows[i]!.pairs[j - from[i]!] = top[0];
      rows[i]!.cost[j - from[i]!] = top[1];
    }
  }

  const result: [Play, Observation][] = [];
  const same = (a: [number, number] | null, b: [number, number]) => a !== null && a[0] === b[0] && a[1] === b[1];
  for (let i = 0, j = 0; i < m && j < n; ) {
    j = Math.max(j, from[i]!);
    if (j >= n) break;
    const here = at(i, j);
    if (j <= to[i]! && same(pairUp(i, j), here)) result.push([left[i++]!, right[j++]!]);
    else if (same(at(i + 1, j), here)) i++;
    else j++;
  }
  return result;
}

/**
 * Splits observations of one track into groups, one group per real play. Feeds
 * are added one at a time, most precise first.
 */
export function groupPlays(observations: Observation[]): Play[] {
  const result: Play[] = [];
  const sorted = [...observations].sort((a, b) => a.start_lo - b.start_lo);
  let nearby: Observation[] = [];
  let reach = -Infinity;
  const finish = () => {
    const feeds = Map.groupBy(nearby, (o) => o.feed);
    let plays: Play[] = [];
    for (const feed of [...feeds.keys()].sort((a, b) => rank(a) - rank(b) || compareText(a, b))) {
      const incoming = feeds.get(feed)!.sort(inTimeOrder);
      const taken = new Set<Observation>();
      for (const [play, o] of align(plays, incoming)) {
        play.push(o);
        taken.add(o);
      }
      plays = [...plays, ...incoming.filter((o) => !taken.has(o)).map((o) => [o])];
      plays.sort((a, b) => inTimeOrder(a[0]!, b[0]!));
    }
    for (const play of plays) result.push(play);
  };
  for (const o of sorted) {
    if (nearby.length && o.start_lo > reach + MAX_SLACK_MS) {
      finish();
      nearby = [];
      reach = -Infinity;
    }
    nearby.push(o);
    reach = Math.max(reach, reachOf(o));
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
    `SELECT o.id, o.item_id, o.feed, o.source_id, o.start_lo, o.start_hi, o.ended_at, o.played_ms, i.duration_ms
     FROM items i CROSS JOIN observations o ON o.item_id = i.id AND o.person_id = ?1 WHERE i.track_id = ?2`,
  );
  const trackDuration = db.query<{ d: number | null }, [number]>(
    "SELECT duration_ms d FROM items WHERE track_id = ? AND duration_ms IS NOT NULL ORDER BY duration_ms LIMIT 1",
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
      const source = play.find((o) => o.played_ms !== null);
      const measured = source?.played_ms ?? null;
      // Playback Reporting may count pauses. The plugins do not, so with them more than the full length means seeking back.
      const played = source?.feed === "jellyfin-reporting" && duration !== null ? Math.min(measured!, duration) : measured;
      insert.run(
        personId, trackId, main.item_id, main.start_hi, played ?? duration, measured === null ? 1 : 0,
        countsAsListen(played, duration) ? 1 : 0, play.map((o) => o.feed).sort().join(","),
      );
    }
  }
}

type StoredItem = Item & { track_id: number | null; uncertain: number };

/**
 * Every item that a change to these could affect: those sharing a key with them,
 * directly or through others. A path ending that was already too common to match
 * by leads nowhere, and is returned as crowded instead.
 */
function relatedItems(db: Database, changedItems: Set<number>): { items: StoredItem[]; crowded: Set<string> } {
  const itemById = db.query<StoredItem, [number]>("SELECT * FROM items WHERE id = ?");
  const keysOf = db.query<{ key: string }, [number]>("SELECT key FROM item_keys WHERE item_id = ?");
  const withKey = db.query<{ item_id: number }, [string]>("SELECT item_id FROM item_keys WHERE key = ?");
  const forget = db.query("DELETE FROM item_keys WHERE item_id = ?");
  const remember = db.query("INSERT INTO item_keys (key, item_id) VALUES (?, ?)");

  const holders = db.query<{ n: number }, [string]>("SELECT count(*) n FROM item_keys WHERE key = ?");
  const found = new Map<number, StoredItem>();
  const crowded = new Set<string>();
  const seen = new Set<string>();
  const keys: string[] = [];
  const reach = (more: Iterable<string>) => {
    for (const key of more) if (!seen.has(key) && seen.add(key)) keys.push(key);
  };
  for (const id of changedItems) {
    const item = itemById.get(id)!;
    found.set(id, item);
    // The old keys count too: whatever this item used to match may have to regroup.
    reach(keysOf.all(id).map((r) => r.key));
    forget.run(id);
    const current = new Set(matchKeys(item));
    for (const key of current) remember.run(key, id);
    reach(current);
  }
  for (let key = keys.pop(); key !== undefined; key = keys.pop()) {
    if (isEndingKey(key)) {
      const { n } = holders.get(key)!;
      if (n > MAX_SAME_ENDING) crowded.add(key);
      if (n > MAX_SAME_ENDING + changedItems.size) continue;
    }
    for (const { item_id } of withKey.all(key)) {
      if (found.has(item_id)) continue;
      found.set(item_id, itemById.get(item_id)!);
      reach(keysOf.all(item_id).map((r) => r.key));
    }
  }
  return { items: [...found.values()], crowded };
}

/**
 * Regroups the items related to those whose description changed, then rebuilds
 * every listen that could be affected, whoever it belongs to.
 */
export function rematch(db: Database, changedItems: Set<number>) {
  const { items, crowded } = relatedItems(db, changedItems);
  const { track, uncertain } = cluster(items, crowded);
  const update = db.query("UPDATE items SET track_id = ?, uncertain = ? WHERE id = ?");
  const tracks = new Set<number>();
  for (const item of items) {
    const next = track.get(item.id)!;
    const unsure = uncertain.has(item.id) ? 1 : 0;
    if (item.track_id !== next || changedItems.has(item.id)) {
      tracks.add(next);
      if (item.track_id !== null) tracks.add(item.track_id);
    }
    if (item.track_id !== next || item.uncertain !== unsure) update.run(next, unsure, item.id);
  }
  const people = db.query<{ p: number }, [number]>(
    `SELECT o.person_id p FROM items i CROSS JOIN observations o ON o.item_id = i.id WHERE i.track_id = ?1
     UNION SELECT person_id FROM listens WHERE track_id = ?1`,
  );
  const affected = new Map<number, number[]>();
  for (const trackId of tracks) {
    for (const { p } of people.all(trackId)) {
      const list = affected.get(p);
      if (list) list.push(trackId);
      else affected.set(p, [trackId]);
    }
  }
  for (const [personId, list] of affected) rebuildListens(db, personId, list);
}
