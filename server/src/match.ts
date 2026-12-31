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

/** Joins items on different servers that point at the same file. */
function matchPaths(items: Item[], groups: Groups) {
  const withPath = items.filter((i) => i.path).map((item) => ({ item, parts: pathParts(item.path!) }));
  type Entry = (typeof withPath)[number];

  for (const same of groupBy(withPath, (e) => JSON.stringify([e.item.source, e.parts, titleKey(e.item.title)])).values()) {
    groups.joinAll(same.map((e) => e.item));
  }

  // A whole library-relative path inside another path is the same file, whatever its tags say.
  // A partial ending needs the same title too.
  const byEnding = groupBy(withPath, (e) => (e.parts.length < 2 ? null : JSON.stringify(e.parts.slice(-2))));
  for (const entries of byEnding.values()) {
    const fits = (a: Entry, b: Entry, shared: number) =>
      a.item.source !== b.item.source &&
      (shared === Math.min(a.parts.length, b.parts.length) ||
        (titleKey(a.item.title) === titleKey(b.item.title) && durationsAgree(a.item, b.item)));
    // The single best partner on another server, or null if there is a tie.
    const best = (from: Entry): Entry | null => {
      let top: Entry[] = [];
      let length = 0;
      for (const to of entries) {
        const shared = sharedEnding(from.parts, to.parts);
        if (shared < length || !fits(from, to, shared)) continue;
        if (shared > length) [top, length] = [[], shared];
        top.push(to);
      }
      return new Set(top.map((e) => groups.find(e.item.id))).size === 1 ? top[0]! : null;
    };
    const pairs: [number, number][] = [];
    for (const entry of entries) {
      const partner = best(entry);
      const back = partner && best(partner);
      if (back && groups.find(back.item.id) === groups.find(entry.item.id)) pairs.push([entry.item.id, partner.item.id]);
    }
    for (const [a, b] of pairs) groups.join(a, b);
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

  matchPaths(items, groups);
  for (const same of groupBy(items, (i) => i.mbid).values()) groups.joinAll(same);
  for (const same of groupBy(items, (i) => i.isrc).values()) groups.joinAll(same);

  matchTimedTags(items, groups, uncertain);
  matchUntimedTags(items, groups, uncertain);

  return { track: new Map(items.map((i) => [i.id, groups.find(i.id)])), uncertain };
}

function matchTimedTags(items: Item[], groups: Groups, uncertain: Set<number>) {
  const mbids = new Map<number, Set<string>>();
  for (const item of items) {
    if (!item.mbid) continue;
    const root = groups.find(item.id);
    mbids.set(root, (mbids.get(root) ?? new Set()).add(item.mbid));
  }
  const joins: Item[][] = [];
  const timed = items.filter((i) => i.duration_ms !== null);
  for (const same of groupBy(timed, (i) => JSON.stringify([titleKey(i.title), artistKey(i.artist)])).values()) {
    same.sort((a, b) => a.duration_ms! - b.duration_ms! || a.id - b.id);
    let run: Item[] = [];
    const finish = () => {
      const roots = new Set(run.map((i) => groups.find(i.id)));
      if (roots.size < 2) return;
      const recordings = new Set([...roots].flatMap((r) => [...(mbids.get(r) ?? [])]));
      const span = run.at(-1)!.duration_ms! - run[0]!.duration_ms!;
      if (span <= DURATION_TOLERANCE_MS && recordings.size <= 1) joins.push(run);
      else for (const i of run) if (!mbids.has(groups.find(i.id))) uncertain.add(i.id);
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
  for (const run of joins) groups.joinAll(run);
}

/** Places items without a duration, such as Spotify's, next to a timed track. */
function matchUntimedTags(items: Item[], groups: Groups, uncertain: Set<number>) {
  const albumKey = (i: Item) => normalize(i.album ?? "");
  const timedRoots = new Set(items.filter((i) => i.duration_ms !== null).map((i) => groups.find(i.id)));

  const candidates = new Map<string, Item[]>();
  for (const item of items) {
    if (!timedRoots.has(groups.find(item.id))) continue;
    // Spotify names the album artist, so a track is findable under either name.
    const names = new Set([artistKey(item.artist), artistKey(item.album_artist ?? item.artist)]);
    for (const name of names) {
      const key = JSON.stringify([titleKey(item.title), name]);
      candidates.set(key, [...(candidates.get(key) ?? []), item]);
    }
  }

  const untimed = items.filter((i) => !timedRoots.has(groups.find(i.id)));
  const joins: Item[][] = [];
  for (const same of groupBy(untimed, (i) => JSON.stringify([titleKey(i.title), artistKey(i.artist), albumKey(i)])).values()) {
    joins.push(same);
    const first = same[0]!;
    const fits = candidates.get(JSON.stringify([titleKey(first.title), artistKey(first.artist)])) ?? [];
    const sameAlbum = fits.filter((c) => albumKey(first) && albumKey(c) === albumKey(first));
    const pool = sameAlbum.length
      ? sameAlbum
      : fits.filter((c) => alternateKinds(c.album) === alternateKinds(first.album));
    const roots = new Set(pool.map((c) => groups.find(c.id)));
    if (roots.size === 1) joins.push([first, pool[0]!]);
    else if (roots.size > 1) for (const i of same) uncertain.add(i.id);
  }
  for (const run of joins) groups.joinAll(run);
}
