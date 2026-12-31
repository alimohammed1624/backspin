import { albumVersion, artistKey, creditWords, isGenericTitle, normalize, titleKey, UNKNOWN_TITLE } from "./normalize.ts";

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
/** Two readings of one file differ only by rounding to whole seconds. */
const SAME_FILE_TOLERANCE_MS = 1500;
/** An ending shared by more files than this, such as "Unknown Artist/Unknown Album/01.mp3", says nothing. */
const MAX_SAME_ENDING = 64;

class Groups {
  private parent = new Map<number, number>();
  constructor(ids: Iterable<number>) {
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
  joinAll(ids: number[]) {
    for (const id of ids) {
      const [x, y] = [this.find(ids[0]!), this.find(id)];
      if (x !== y) this.parent.set(Math.max(x, y), Math.min(x, y));
    }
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

/** What an item is called by this artist, or null if its tags do not say enough to match by. */
function songKey(item: Item, name = item.artist as string | null): string | null {
  const artist = artistKey(name);
  if (artist === null || item.title === UNKNOWN_TITLE) return null;
  // Every album can have its own "Intro".
  const album = isGenericTitle(item.title) ? normalize(item.album ?? "") : null;
  return JSON.stringify([titleKey(item.title), artist, album]);
}

/**
 * Everything two items must share at least one of to be matched. Items without
 * a common key, even through others, never affect each other.
 */
export function matchKeys(item: Item): string[] {
  const keys: string[] = [];
  if (item.mbid) keys.push(`m:${item.mbid}`);
  if (item.isrc) keys.push(`i:${item.isrc}`);
  for (const song of new Set([songKey(item), songKey(item, item.album_artist)])) if (song !== null) keys.push(`t:${song}`);
  if (item.path) {
    const parts = pathParts(item.path);
    keys.push(`f:${JSON.stringify([item.source, parts])}`);
    if (parts.length >= 3) keys.push(`p:${JSON.stringify(parts.slice(-3))}`);
  }
  return keys;
}

const isSubset = (a: Set<string>, b: Set<string>) => [...a].every((word) => b.has(word));

/** True when each set of names contains the smaller ones, so all could describe one performance. */
function creditsAgree(credits: Set<string>[]): boolean {
  const sorted = [...credits].sort((a, b) => a.size - b.size);
  return sorted.every((set, i) => i === 0 || isSubset(sorted[i - 1]!, set));
}

class Matcher {
  private groups: Groups;
  private uncertain = new Set<number>();

  constructor(private items: Item[]) {
    this.groups = new Groups(items.map((i) => i.id));
  }

  run(): Clusters {
    this.join(this.samePaths(), {});
    this.join([...groupBy(this.items, (i) => i.mbid).values()], { credits: false, versions: false });
    this.join([...groupBy(this.items, (i) => i.isrc).values()], { versions: false });
    this.join(this.sameTimedTags(), { tags: true });
    this.join(this.sameUntimedTags(), { tags: true });

    // A doubt is settled once the item has a partner from another source that was never in doubt.
    const settled = new Map<number, Set<string>>();
    for (const i of this.items) {
      if (this.uncertain.has(i.id)) continue;
      const root = this.groups.find(i.id);
      settled.set(root, (settled.get(root) ?? new Set()).add(i.source));
    }
    for (const i of this.items) {
      const partners = settled.get(this.groups.find(i.id));
      if (partners && [...partners].some((source) => source !== i.source)) this.uncertain.delete(i.id);
    }
    return { track: new Map(this.items.map((i) => [i.id, this.groups.find(i.id)])), uncertain: this.uncertain };
  }

  /**
   * Joins each list of equal-looking items. All lists of a stage are weighed
   * together: if a chain of them would connect tracks that contradict each other,
   * that whole chain is left apart and marked uncertain. So neither the order of
   * the input nor a third track in the middle can cause a wrong match.
   */
  private join(lists: Item[][], checks: { versions?: boolean; credits?: boolean; tags?: boolean }) {
    const chains = new Groups(this.items.map((i) => i.id));
    for (const list of lists) chains.joinAll(list.map((i) => this.groups.find(i.id)));
    const members = new Map<number, Item[]>();
    const inLists = new Set(lists.flat().map((i) => chains.find(this.groups.find(i.id))));
    for (const item of this.items) {
      const chain = chains.find(this.groups.find(item.id));
      if (!inLists.has(chain)) continue;
      const list = members.get(chain);
      if (list) list.push(item);
      else members.set(chain, [item]);
    }
    const contradictory = new Set<number>();
    for (const [chain, items] of members) if (!this.canBeOne(items, checks)) contradictory.add(chain);

    const joins: number[][] = [];
    for (const list of lists) {
      if (!contradictory.has(chains.find(this.groups.find(list[0]!.id)))) joins.push(list.map((i) => i.id));
      else if (new Set(list.map((i) => this.groups.find(i.id))).size > 1) {
        for (const i of list) if (!i.mbid) this.uncertain.add(i.id);
      }
    }
    for (const ids of joins) this.groups.joinAll(ids);
  }

  private canBeOne(items: Item[], { versions = true, credits = true, tags = false }): boolean {
    if (new Set(items.map((i) => i.mbid).filter(Boolean)).size > 1) return false;
    const already = [...groupBy(items, (i) => String(this.groups.find(i.id))).values()];
    if (already.length < 2) return true;
    if (versions) {
      // Groups made by a recording ID may span albums, so one version in common is enough.
      const sets = already.map((g) => new Set(g.map((i) => albumVersion(i.album)).filter((v) => v !== null))).filter((s) => s.size);
      if (sets.length && ![...sets[0]!].some((v) => sets.every((s) => s.has(v)))) return false;
    }
    if (tags) {
      // One file under two titles has a wrong tag somewhere, so its tags are no reason to join it to more.
      const titles = (g: Item[]) => new Set(g.filter((i) => i.title !== UNKNOWN_TITLE && artistKey(i.artist) !== null).map((i) => titleKey(i.title)));
      if (already.some((g) => !g.some((i) => i.mbid) && titles(g).size > 1)) return false;
      // A group joined by path or ID may already span more than tags would allow. It must not reach further.
      const spans = already
        .map((g) => g.flatMap((i) => i.duration_ms ?? []))
        .filter((g) => g.length)
        .map((g) => Math.max(...g) - Math.min(...g));
      const all = items.flatMap((i) => i.duration_ms ?? []);
      const span = all.length ? Math.max(...all) - Math.min(...all) : 0;
      if (span > Math.max(DURATION_TOLERANCE_MS, ...spans)) return false;
    }
    return !credits || creditsAgree(already.map((g) => new Set(g.flatMap((i) => [...creditWords(i)]))));
  }

  /** Finds items that point at the same file. */
  private samePaths(): Item[][] {
    const result: Item[][] = [];
    const parts = new Map(this.items.filter((i) => i.path).map((i) => [i, pathParts(i.path!)]));

    // One server can give a file a new ID. Two of its libraries can also hold equal paths, so the tags must be equal.
    const file = new Map<Item, Item[]>([...parts.keys()].map((i) => [i, [i]]));
    for (const same of groupBy(parts.keys(), (i) => JSON.stringify([i.source, parts.get(i)])).values()) {
      const equal = groupBy(same, (i) =>
        JSON.stringify([titleKey(i.title), artistKey(i.artist), [...creditWords(i)].sort(), albumVersion(i.album), i.duration_ms === null]));
      for (const list of equal.values()) {
        const runs = list[0]!.duration_ms === null ? [{ run: list, clear: true }] : runsByDuration(list);
        for (const { run, clear } of runs) {
          if (run.length < 2) continue;
          if (!clear) for (const i of run) this.uncertain.add(i.id);
          else {
            result.push(run);
            for (const i of run) file.set(i, run);
          }
        }
      }
    }

    const endings = new Map<string, Item[]>();
    const ending = (i: Item, n: number) => JSON.stringify(parts.get(i)!.slice(-n));
    for (const [i, p] of parts) {
      for (let n = 3; n <= p.length; n++) {
        const key = ending(i, n);
        const list = endings.get(key);
        if (list) list.push(i);
        else endings.set(key, [i]);
      }
    }
    // The files on other servers with the longest fitting ending. More than one means a tie.
    const best = (from: Item): Item[][] => {
      const length = parts.get(from)!.length;
      for (let n = length; n >= 3; n--) {
        const near = endings.get(ending(from, n))!;
        if (near.length > MAX_SAME_ENDING) return [];
        const fitting = near.filter((to) => {
          const whole = n === Math.min(length, parts.get(to)!.length);
          return to.source !== from.source && sameFile(from, to, whole || n >= 4);
        });
        if (fitting.length) return [...new Set(fitting.map((to) => file.get(to)!))];
      }
      return [];
    };
    for (const item of parts.keys()) {
      const top = best(item);
      if (top.length > 1) this.uncertain.add(item.id);
      if (top.length !== 1) continue;
      const mutual = top[0]!.every((to) => {
        const back = best(to);
        return back.length === 1 && back[0] === file.get(item);
      });
      if (mutual) result.push([item, ...top[0]!]);
    }
    return result;
  }

  private sameTimedTags(): Item[][] {
    const timed = groupBy(this.items, (i) => (i.duration_ms === null ? null : songKey(i)));
    return [...timed.values()].flatMap((same) =>
      this.byVersion(same).flatMap((version) =>
        this.byCredits(version).flatMap((list) =>
          runsByDuration(list).flatMap(({ run, clear }) => {
            if (clear) return [run];
            if (new Set(run.map((i) => this.groups.find(i.id))).size > 1) for (const i of run) this.uncertain.add(i.id);
            return [];
          }),
        ),
      ),
    );
  }

  /** Places items without a duration, such as Spotify's, next to a timed track. */
  private sameUntimedTags(): Item[][] {
    const timedRoots = new Set(this.items.filter((i) => i.duration_ms !== null).map((i) => this.groups.find(i.id)));
    const isTimed = (i: Item) => timedRoots.has(this.groups.find(i.id));
    const candidates = new Map<string, Item[]>();
    const add = (song: string | null, kind: string, item: Item) => {
      if (song === null) return;
      const key = kind + song;
      const list = candidates.get(key);
      if (list) list.push(item);
      else candidates.set(key, [item]);
    };
    for (const item of this.items) {
      if (!isTimed(item)) continue;
      add(songKey(item), "artist", item);
      // Spotify names the album artist, so its tracks may be found under that name too.
      const byAlbumArtist = songKey(item, item.album_artist);
      if (byAlbumArtist !== songKey(item)) add(byAlbumArtist, "album artist", item);
    }

    const result: Item[][] = [];
    const untimed = groupBy(this.items, (i) => {
      const song = songKey(i);
      return song === null || isTimed(i) ? null : JSON.stringify([i.source === "spotify", song, normalize(i.album ?? "")]);
    });
    for (const same of untimed.values()) {
      for (const list of this.byCredits(same)) {
        result.push(list);
        const first = list[0]!;
        const song = songKey(first)!;
        const words = new Set(list.flatMap((i) => [...creditWords(i)]));
        const fits = [
          ...(candidates.get(`artist${song}`) ?? []),
          ...(first.source === "spotify" ? candidates.get(`album artist${song}`) ?? [] : []),
        ].filter((c) => creditsAgree([words, creditWords(c)]));
        const version = albumVersion(first.album);
        const sameAlbum = fits.filter((c) => first.album && normalize(c.album ?? "") === normalize(first.album));
        const pool = sameAlbum.length ? sameAlbum : fits.filter((c) => version === null || albumVersion(c.album) === version);
        const roots = new Set(pool.map((c) => this.groups.find(c.id)));
        if (roots.size === 1) result.push([...list, ...pool]);
        else if (roots.size > 1) for (const i of list) this.uncertain.add(i.id);
      }
    }
    return result;
  }

  /** Splits by the version an album stands for. Items without an album join the only version, if there is just one. */
  private byVersion(items: Item[]): Item[][] {
    const versions = groupBy(items, (i) => albumVersion(i.album));
    const unknown = items.filter((i) => albumVersion(i.album) === null);
    if (!unknown.length) return [...versions.values()];
    if (versions.size <= 1) return [items];
    for (const i of unknown) this.uncertain.add(i.id);
    return [...versions.values(), unknown];
  }

  /** Splits by who performs, so "Composer; Pianist A" and "Composer; Pianist B" stay apart. */
  private byCredits(items: Item[]): Item[][] {
    const words = new Map(items.map((i) => [i, creditWords(i)]));
    if (creditsAgree([...words.values()])) return [items];
    const fullest = [...words.values()].filter((set) => ![...words.values()].some((other) => other.size > set.size && isSubset(set, other)));
    const lists = groupBy(items, (i) => {
      const fits = new Set(fullest.filter((set) => isSubset(words.get(i)!, set)).map((set) => JSON.stringify([...set].sort())));
      if (fits.size > 1) this.uncertain.add(i.id);
      return JSON.stringify([...fits].sort());
    });
    return [...lists.values()];
  }
}

/** Splits items into runs of nearly equal length. A chain that drifts too far has no clear members. */
function runsByDuration(items: Item[]): { run: Item[]; clear: boolean }[] {
  const runs: Item[][] = [];
  for (const item of [...items].sort((a, b) => a.duration_ms! - b.duration_ms!)) {
    const run = runs.at(-1);
    if (run && item.duration_ms! - run.at(-1)!.duration_ms! <= DURATION_TOLERANCE_MS) run.push(item);
    else runs.push([item]);
  }
  return runs.map((run) => ({ run, clear: run.at(-1)!.duration_ms! - run[0]!.duration_ms! <= DURATION_TOLERANCE_MS }));
}

/** Whether two items whose paths end alike are one file. `strong` means that little or none of the path differs. */
function sameFile(a: Item, b: Item, strong: boolean): boolean {
  const lengths = a.duration_ms !== null && b.duration_ms !== null;
  if (lengths && Math.abs(a.duration_ms! - b.duration_ms!) > SAME_FILE_TOLERANCE_MS) return false;
  if (!creditsAgree([creditWords(a), creditWords(b)])) return false;
  const [x, y] = [artistKey(a.artist), artistKey(b.artist)];
  if (x !== null && y !== null) {
    if (x !== y) return false;
    if (a.title !== UNKNOWN_TITLE && titleKey(a.title) === titleKey(b.title)) return true;
  }
  // The tags are missing, wrong, or not read yet on one server. Then the path has to carry the match.
  const unread = [a, b].some((i) => artistKey(i.artist) === null && i.duration_ms === null);
  return strong && (lengths || unread);
}

/** Groups items that are the same recording. The result does not depend on the order of the input. */
export function cluster(items: Item[]): Clusters {
  return new Matcher([...items].sort((a, b) => a.id - b.id)).run();
}
