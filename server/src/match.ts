import { alternateKinds, artistKey, normalize, titleKey } from "./normalize.ts";

export interface Item {
  id: number;
  source: string;
  title: string;
  artist: string;
  album_artist: string | null;
  album: string | null;
  duration_ms: number | null;
  path: string | null;
  mbid: string | null;
  isrc: string | null;
}

export interface Clusters {
  /** Item ID to track ID. A track is named after its lowest item ID. */
  track: Map<number, number>;
  uncertain: Set<number>;
}

const DURATION_TOLERANCE_MS = 3000;

class Groups {
  private parent = new Map<number, number>();
  constructor(ids: number[]) {
    for (const id of ids) this.parent.set(id, id);
  }
  find(id: number): number {
    let root = id;
    while (this.parent.get(root) !== root) root = this.parent.get(root)!;
    while (this.parent.get(id) !== root) {
      const next = this.parent.get(id)!;
      this.parent.set(id, root);
      id = next;
    }
    return root;
  }
  join(a: number, b: number) {
    const [x, y] = [this.find(a), this.find(b)];
    if (x !== y) this.parent.set(Math.max(x, y), Math.min(x, y));
  }
  joinAll(items: Item[]) {
    for (const item of items) this.join(items[0]!.id, item.id);
  }
  copy(): Groups {
    const other = new Groups([]);
    other.parent = new Map(this.parent);
    return other;
  }
}

function groupBy<T>(values: Iterable<T>, key: (value: T) => string | null): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const value of values) {
    const k = key(value);
    if (k === null) continue;
    const list = result.get(k);
    if (list) list.push(value);
    else result.set(k, [value]);
  }
  return result;
}

const pathParts = (path: string) => path.normalize("NFC").split(/[\\/]+/).filter(Boolean);

function sharedEnding(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

function durationsAgree(a: Item, b: Item): boolean {
  if (a.duration_ms === null || b.duration_ms === null) return true;
  return Math.abs(a.duration_ms - b.duration_ms) <= DURATION_TOLERANCE_MS;
}

function artistsAgree(a: Item, b: Item): boolean {
  const [x, y] = [artistKey(a.artist), artistKey(b.artist)];
  return x === null || y === null || x === y;
}

const versionOf = (i: Item) => alternateKinds(`${i.title} ${i.album ?? ""}`);

const tagsAgree = (a: Item, b: Item) =>
  titleKey(a.title) === titleKey(b.title) && versionOf(a) === versionOf(b) && artistsAgree(a, b) && durationsAgree(a, b);

/** Splits items into runs of nearly equal length. A chain that drifts too far has no clear members. */
function runsByDuration(items: Item[]): { run: Item[]; clear: boolean }[] {
  const sorted = [...items].sort((a, b) => a.duration_ms! - b.duration_ms!);
  const runs: Item[][] = [];
  for (const item of sorted) {
    const run = runs.at(-1);
    if (run && item.duration_ms! - run.at(-1)!.duration_ms! <= DURATION_TOLERANCE_MS) run.push(item);
    else runs.push([item]);
  }
  return runs.map((run) => ({ run, clear: run.at(-1)!.duration_ms! - run[0]!.duration_ms! <= DURATION_TOLERANCE_MS }));
}

/** Above this many files with one ending, such as "Disc 1/01.flac", the ending says nothing. */
const MAX_SAME_ENDING = 64;

/** Finds items that point at the same file. */
function samePaths(items: Item[], uncertain: Set<number>): Item[][] {
  const result: Item[][] = [];
  const withPath = items.filter((i) => i.path).map((item) => ({ item, parts: pathParts(item.path!) }));
  type Entry = (typeof withPath)[number];

  const sameFile = new Map<Item, Item[]>();
  // One server can give a file a new ID. Two of its libraries can also hold equal paths, so the tags must be equal.
  for (const same of groupBy(withPath, (e) => JSON.stringify([e.item.source, e.parts])).values()) {
    if (same.length < 2) continue;
    const members = same.map((e) => e.item);
    const equal = groupBy(members, (i) =>
      JSON.stringify([titleKey(i.title), artistKey(i.artist), versionOf(i), i.duration_ms === null]));
    for (const list of equal.values()) {
      const lists = list[0]!.duration_ms === null ? [list] : runsByDuration(list).filter((r) => r.clear).map((r) => r.run);
      for (const one of lists) {
        result.push(one);
        for (const i of one) sameFile.set(i, one);
      }
    }
    for (const i of members) {
      if (members.some((other) => other !== i && !sameFile.get(i)?.includes(other) && tagsAgree(i, other))) uncertain.add(i.id);
    }
  }

  const fits = (a: Entry, b: Entry, shared: number) => {
    if (a.item.source === b.item.source) return false;
    if (shared >= 3 && durationsAgree(a.item, b.item)) {
      // A whole library-relative path is enough, even before one server has read the tags.
      if (shared === Math.min(a.parts.length, b.parts.length)) return true;
      if (a.item.duration_ms !== null && b.item.duration_ms !== null && artistsAgree(a.item, b.item)) return true;
    }
    // "Disc 1/01.flac" and a title are not enough. The artists or the lengths must be known to agree as well.
    const artists = artistKey(a.item.artist) !== null && artistKey(b.item.artist) !== null;
    const lengths = a.item.duration_ms !== null && b.item.duration_ms !== null;
    return shared >= 2 && (artists || lengths) && tagsAgree(a.item, b.item);
  };
  const ending = (e: Entry, n: number, title = "") => (e.parts.length < n ? null : JSON.stringify([title, e.parts.slice(-n)]));
  const three = groupBy(withPath, (e) => ending(e, 3));
  const two = groupBy(withPath, (e) => ending(e, 2, titleKey(e.item.title)));

  // The best partners on another server. More than one file means a tie.
  const best = (from: Entry): Item[] => {
    const nearby = new Set([
      ...(three.get(ending(from, 3) ?? "") ?? []),
      ...(two.get(ending(from, 2, titleKey(from.item.title)) ?? "") ?? []),
    ]);
    if (nearby.size > MAX_SAME_ENDING) return [];
    let top: Item[] = [];
    let length = 0;
    for (const to of nearby) {
      const shared = sharedEnding(from.parts, to.parts);
      if (shared < length || !fits(from, to, shared)) continue;
      if (shared > length) [top, length] = [[], shared];
      top.push(to.item);
    }
    return top;
  };
  const entryOf = new Map(withPath.map((e) => [e.item, e]));
  const oneFile = (list: Item[]) => new Set(list.map((i) => entryOf.get(i)!.parts.join("/"))).size === 1;
  for (const entry of withPath) {
    const top = best(entry);
    if (!top.length) continue;
    if (!oneFile(top)) uncertain.add(entry.item.id);
    else if (top.length === 1) {
      const back = best(entryOf.get(top[0]!)!);
      if (oneFile(back) && back.includes(entry.item)) result.push([entry.item, top[0]!]);
    } else {
      // Several IDs for one path on the other server. Join only if they are plainly one track.
      if (top.every((i) => sameFile.get(top[0]!)?.includes(i))) result.push([entry.item, ...top]);
      else uncertain.add(entry.item.id);
    }
  }
  return result;
}

/**
 * Joins each list of equal-looking items. Lists that share an item count as one,
 * so no chain of them can connect two MusicBrainz recordings. If one would, none
 * of its joins happen, and the items without an ID could be either.
 */
function joinRecordings(lists: Item[][], items: Item[], groups: Groups, uncertain: Set<number>) {
  const before = groups.copy();
  const joined = groups.copy();
  for (const list of lists) joined.joinAll(list);
  const recordings = new Map<number, Set<string>>();
  const known = new Set<number>();
  for (const { id, mbid } of items) {
    if (!mbid) continue;
    known.add(before.find(id));
    const root = joined.find(id);
    recordings.set(root, (recordings.get(root) ?? new Set()).add(mbid));
  }
  for (const list of lists) {
    if ((recordings.get(joined.find(list[0]!.id))?.size ?? 0) <= 1) groups.joinAll(list);
    else for (const i of list) if (!known.has(before.find(i.id))) uncertain.add(i.id);
  }
}

/**
 * Groups items that are the same recording. Every decision in a stage uses the
 * groups as they stood when the stage began, so input order never matters.
 */
export function cluster(input: Item[]): Clusters {
  const items = [...input].sort((a, b) => a.id - b.id);
  const groups = new Groups(items.map((i) => i.id));
  const uncertain = new Set<number>();

  joinRecordings(samePaths(items, uncertain), items, groups, uncertain);
  for (const same of groupBy(items, (i) => i.mbid).values()) groups.joinAll(same);
  joinRecordings([...groupBy(items, (i) => i.isrc).values()], items, groups, uncertain);
  joinRecordings(sameTimedTags(items, groups, uncertain), items, groups, uncertain);
  joinRecordings(sameUntimedTags(items, groups, uncertain), items, groups, uncertain);

  // A doubt no longer matters once the item has a partner from another source.
  const sources = new Map<number, Set<string>>();
  for (const i of items) sources.set(groups.find(i.id), (sources.get(groups.find(i.id)) ?? new Set()).add(i.source));
  for (const id of uncertain) if (sources.get(groups.find(id))!.size > 1) uncertain.delete(id);

  return { track: new Map(items.map((i) => [i.id, groups.find(i.id)])), uncertain };
}

function sameTimedTags(items: Item[], groups: Groups, uncertain: Set<number>): Item[][] {
  const result: Item[][] = [];
  const timed = groupBy(items, (i) => {
    const artist = artistKey(i.artist);
    return i.duration_ms === null || artist === null ? null : JSON.stringify([titleKey(i.title), artist, versionOf(i)]);
  });
  for (const same of timed.values()) {
    for (const { run, clear } of runsByDuration(same)) {
      if (clear) result.push(run);
      else if (new Set(run.map((i) => groups.find(i.id))).size > 1) for (const i of run) uncertain.add(i.id);
    }
  }
  return result;
}

/** Places items without a duration, such as Spotify's, next to a timed track. */
function sameUntimedTags(items: Item[], groups: Groups, uncertain: Set<number>): Item[][] {
  const albumKey = (i: Item) => normalize(i.album ?? "");
  const timedRoots = new Set(items.filter((i) => i.duration_ms !== null).map((i) => groups.find(i.id)));

  const candidates = new Map<string, Item[]>();
  for (const item of items) {
    if (!timedRoots.has(groups.find(item.id))) continue;
    // Spotify names the album artist, so a track is findable under either name.
    for (const name of new Set([artistKey(item.artist), artistKey(item.album_artist)])) {
      if (name === null) continue;
      const key = JSON.stringify([titleKey(item.title), name, versionOf(item)]);
      const list = candidates.get(key);
      if (list) list.push(item);
      else candidates.set(key, [item]);
    }
  }

  const result: Item[][] = [];
  const untimed = groupBy(items, (i) => {
    const artist = artistKey(i.artist);
    if (artist === null || timedRoots.has(groups.find(i.id))) return null;
    return JSON.stringify([titleKey(i.title), artist, versionOf(i), albumKey(i)]);
  });
  for (const same of untimed.values()) {
    const first = same[0]!;
    const fits = candidates.get(JSON.stringify([titleKey(first.title), artistKey(first.artist), versionOf(first)])) ?? [];
    const sameAlbum = fits.filter((c) => albumKey(first) && albumKey(c) === albumKey(first));
    const pool = sameAlbum.length ? sameAlbum : fits;
    const roots = new Set(pool.map((c) => groups.find(c.id)));
    result.push(roots.size === 1 ? [...same, ...pool] : same);
    if (roots.size > 1) for (const i of same) uncertain.add(i.id);
  }
  return result;
}
