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

const tagsAgree = (a: Item, b: Item) =>
  titleKey(a.title) === titleKey(b.title) && artistsAgree(a, b) && durationsAgree(a, b);

const versionOf = (i: Item) => alternateKinds(`${i.title} ${i.album ?? ""}`);

/** Joins items that point at the same file. */
function matchPaths(items: Item[], groups: Groups, uncertain: Set<number>) {
  const withPath = items.filter((i) => i.path).map((item) => ({ item, parts: pathParts(item.path!) }));
  type Entry = (typeof withPath)[number];

  // One server can give a file a new ID. Two of its libraries can also hold equal paths, so tags decide.
  const pairs: [number, number][] = [];
  for (const same of groupBy(withPath, (e) => JSON.stringify([e.item.source, e.parts])).values()) {
    for (const entry of same) {
      const twin = same.find((other) => tagsAgree(entry.item, other.item))!;
      pairs.push([entry.item.id, twin.item.id]);
    }
  }
  for (const [a, b] of pairs) groups.join(a, b);
  pairs.length = 0;

  const fits = (a: Entry, b: Entry, shared: number) => {
    if (a.item.source === b.item.source) return false;
    // A whole library-relative path is enough, even when one server has not read the tags yet.
    if (shared >= 3 && shared === Math.min(a.parts.length, b.parts.length)) return durationsAgree(a.item, b.item);
    return tagsAgree(a.item, b.item);
  };
  const byEnding = groupBy(withPath, (e) => (e.parts.length < 2 ? null : JSON.stringify(e.parts.slice(-2))));
  for (const entries of byEnding.values()) {
    // The best partners on another server. More than one file means a tie.
    const best = (from: Entry): Entry[] => {
      let top: Entry[] = [];
      let length = 0;
      for (const to of entries) {
        const shared = sharedEnding(from.parts, to.parts);
        if (shared < length || !fits(from, to, shared)) continue;
        if (shared > length) [top, length] = [[], shared];
        top.push(to);
      }
      return top;
    };
    const single = (top: Entry[]) => (new Set(top.map((e) => groups.find(e.item.id))).size === 1 ? top[0]! : null);
    for (const entry of entries) {
      const top = best(entry);
      const partner = single(top);
      if (!partner) {
        if (top.length) uncertain.add(entry.item.id);
        continue;
      }
      const back = single(best(partner));
      if (back && groups.find(back.item.id) === groups.find(entry.item.id)) pairs.push([entry.item.id, partner.item.id]);
    }
  }
  for (const [a, b] of pairs) groups.join(a, b);
}

/**
 * Joins each list of equal-looking items, unless their MusicBrainz IDs show they
 * are different recordings. Then the ones without an ID could be either.
 */
function joinRecordings(lists: Item[][], items: Item[], groups: Groups, uncertain: Set<number>) {
  const mbids = new Map<number, Set<string>>();
  for (const item of items) {
    if (!item.mbid) continue;
    const root = groups.find(item.id);
    mbids.set(root, (mbids.get(root) ?? new Set()).add(item.mbid));
  }
  const agreed = lists.filter((list) => {
    const roots = new Set(list.map((i) => groups.find(i.id)));
    if (roots.size < 2) return false;
    if (new Set([...roots].flatMap((r) => [...(mbids.get(r) ?? [])])).size <= 1) return true;
    for (const i of list) if (!mbids.has(groups.find(i.id))) uncertain.add(i.id);
    return false;
  });
  for (const list of agreed) groups.joinAll(list);
}

/**
 * Groups items that are the same recording. Every decision in a stage uses the
 * groups as they stood when the stage began, so input order never matters.
 */
export function cluster(input: Item[]): Clusters {
  const items = [...input].sort((a, b) => a.id - b.id);
  const groups = new Groups(items.map((i) => i.id));
  const uncertain = new Set<number>();

  matchPaths(items, groups, uncertain);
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
    same.sort((a, b) => a.duration_ms! - b.duration_ms! || a.id - b.id);
    let run: Item[] = [];
    const finish = () => {
      if (run.at(-1)!.duration_ms! - run[0]!.duration_ms! <= DURATION_TOLERANCE_MS) result.push(run);
      else if (new Set(run.map((i) => groups.find(i.id))).size > 1) for (const i of run) uncertain.add(i.id);
    };
    for (const item of same) {
      if (run.length && item.duration_ms! - run.at(-1)!.duration_ms! > DURATION_TOLERANCE_MS) {
        finish();
        run = [];
      }
      run.push(item);
    }
    finish();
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
    result.push(roots.size === 1 ? [...same, pool[0]!] : same);
    if (roots.size > 1) for (const i of same) uncertain.add(i.id);
  }
  return result;
}
