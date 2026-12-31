import { expect, test } from "bun:test";
import { cluster, type Item } from "../src/match.ts";
import { albumVersion, artistKey, normalize, titleKey, UNKNOWN_TITLE } from "../src/normalize.ts";

let nextId = 1;
const item = (over: Partial<Item>): Item => ({
  id: nextId++, source: "navidrome", title: "Song", artist: "Band", album_artist: null, album: "Album",
  duration_ms: 200_000, path: null, mbid: null, isrc: null, ...over,
});

/** Checks the grouping, and that it is the same whichever order the items were first seen in. */
function expectGroups(items: Omit<Item, "id">[], groups: number[][], uncertain: number[] = []) {
  for (let turn = 0; turn < 24; turn++) {
    const order = items.map((_, i) => i).sort((a, b) => ((a + 1) * (turn * 7 + 3)) % 31 - ((b + 1) * (turn * 7 + 3)) % 31);
    const withIds = order.map((index, id) => ({ ...items[index]!, id: id + 1 }));
    const result = cluster(withIds);
    const found = Map.groupBy(order, (index) => result.track.get(order.indexOf(index) + 1)!);
    const sorted = (g: number[][]) => g.map((x) => [...x].sort((a, b) => a - b)).sort((a, b) => a[0]! - b[0]!);
    expect(sorted([...found.values()])).toEqual(sorted(groups));
    expect(order.filter((index) => result.uncertain.has(order.indexOf(index) + 1)).sort()).toEqual([...uncertain].sort());
  }
}

test("names compare without case, accents or punctuation, in any script", () => {
  expect(normalize("Beyoncé & Jay‐Z")).toBe("beyonce and jay z");
  expect(normalize("がんばれ")).not.toBe(normalize("かんはれ"));
  expect(normalize("???")).toBe("???");
  expect(titleKey("Song (feat. Guest) - 2011 Remaster")).toBe("song");
  expect(titleKey("Song feat. Guest - Live")).toBe("song live");
  expect(titleKey("Song feat. Guest (Live)")).toBe("song live");
  expect(titleKey("Song ft. Guest [Acoustic]")).toBe("song acoustic");
  expect(normalize("Мой")).not.toBe(normalize("Мои"));
  expect(titleKey("Remastered")).toBe("remastered");
  expect(artistKey("Band feat. Guest")).toBe("band");
  expect(artistKey("AC/DC")).toBe("ac dc");
  for (const name of ["[Unknown Artist]", "[unknown]", "Unknown", "Various Artists"]) expect(artistKey(name)).toBeNull();
  for (const album of ["In Concert", "En Vivo", "Orchestral Versions", "Radio Edits"]) expect(albumVersion(album)).not.toBe("");
  expect([albumVersion("Greatest Hits"), albumVersion(null)]).toEqual(["", null]);
});

test("the same file matches through different mount points", () => {
  expectGroups(
    [item({ path: "Band/Album/01 Song.flac", artist: "Band" }),
     item({ source: "jellyfin", path: "/extended/Music/Band/Album/01 Song.flac", artist: "Band; Guest" })],
    [[0, 1]],
  );
});

test("a whole relative path matches even before the tags are read", () => {
  expectGroups(
    [item({ path: "Band/Album/01 Song.flac" }),
     item({ source: "jellyfin", path: "/m/Band/Album/01 Song.flac", title: "01 Song", artist: "Unknown artist", duration_ms: null })],
    [[0, 1]],
  );
});

test("equal endings go to the longest shared path, and ties stay apart", () => {
  const intro = { title: "Intro", album: "Greatest Hits" };
  expectGroups(
    [item({ ...intro, artist: "A", path: "A/Greatest Hits/01 Intro.flac" }),
     item({ ...intro, artist: "B", path: "B/Greatest Hits/01 Intro.flac" }),
     item({ ...intro, artist: "A", source: "jellyfin", path: "/m/A/Greatest Hits/01 Intro.flac" })],
    [[0, 2], [1]],
  );
  expectGroups(
    [item({ ...intro, artist: "A", path: "A/Greatest Hits/01 Intro.flac" }),
     item({ ...intro, artist: "B", path: "B/Greatest Hits/01 Intro.flac" }),
     item({ ...intro, artist: "Unknown artist", source: "jellyfin", path: "/m/C/Greatest Hits/01 Intro.flac" })],
    [[0], [1], [2]],
  );
});

test("a short or repeated path does not join different songs", () => {
  const path = "Greatest Hits/01 - Intro.mp3";
  expectGroups(
    [item({ path, title: "Intro", artist: "A" }), item({ source: "jellyfin", path: `/m/B/${path}`, title: "Opening", artist: "B" })],
    [[0], [1]],
  );
  expectGroups(
    [item({ path: "A/B/1.mp3", artist: "A", duration_ms: 200_000 }), item({ path: "A/B/1.mp3", artist: "B", duration_ms: 400_000 })],
    [[0], [1]],
  );
  expectGroups([item({ path: "A/B/1.mp3" }), item({ path: "A/B/1.mp3" })], [[0, 1]]);
});

test("tracks without a known artist never match on tags", () => {
  const blank = { title: "Track 01", artist: "Unknown artist", album: null };
  expectGroups([item({ ...blank, path: "/m/A/X/1.mp3" }), item({ ...blank, path: "/m/B/Y/1.mp3" })], [[0], [1]]);
  expectGroups([item({ ...blank, duration_ms: null }), item({ ...blank, duration_ms: null, source: "spotify" })], [[0], [1]]);
});

test("a live album keeps its version apart, with or without lengths", () => {
  for (const duration_ms of [200_000, null]) {
    expectGroups(
      [item({ album: "Studio", duration_ms }), item({ album: "Live in Paris", duration_ms }), item({ source: "jellyfin", album: "Live in Paris", duration_ms })],
      [[0], [1, 2]],
    );
  }
});

test("tags match within three seconds, but not across versions", () => {
  expectGroups(
    [item({}), item({ source: "jellyfin", duration_ms: 202_500 }), item({ title: "Song (Live)" }), item({ duration_ms: 290_000 })],
    [[0, 1], [2], [3]],
  );
});

test("a chain of close durations is uncertain", () => {
  expectGroups(
    [item({ duration_ms: 200_000 }), item({ duration_ms: 202_500 }), item({ duration_ms: 205_000 })],
    [[0], [1], [2]], [0, 1, 2],
  );
});

test("different recording IDs keep equal tags apart", () => {
  expectGroups([item({ mbid: "a" }), item({ mbid: "b" }), item({ source: "jellyfin" })], [[0], [1], [2]], [2]);
});

test("different recording IDs also win over an ISRC and over a missing length", () => {
  const isrc = "USABC1234567";
  expectGroups([item({ mbid: "a", isrc, title: "One" }), item({ mbid: "b", isrc, title: "Two" })], [[0], [1]]);
  expectGroups([item({ mbid: "a" }), item({ source: "jellyfin", mbid: "b", duration_ms: null })], [[0], [1]]);
});

test("no chain of matches can connect two recording IDs", () => {
  const clash = { title: "Clash", duration_ms: null };
  expectGroups([item({ ...clash, album: "One", mbid: "a" }), item({ ...clash, album: "Two", mbid: "b" }), item({ title: "Clash", source: "jellyfin", album: "Three" })],
    [[0], [1], [2]], [2]);
  const path = "A/B/1.mp3";
  expectGroups(
    [item({ title: "X", path, isrc: "I1" }), item({ title: "X", path, isrc: "I2" }),
     item({ title: "Y", mbid: "a", isrc: "I1" }), item({ title: "Z", mbid: "b", isrc: "I2" })],
    [[0, 1], [2], [3]], [0, 1],
  );
});

test("one path used by several artists on a server stays apart", () => {
  const same = { path: "Disc/01.flac", title: "Intro" };
  expectGroups([item({ ...same, artist: "Ada" }), item({ ...same, artist: "Bea" }), item({ ...same, artist: "Unknown artist" })], [[0], [1], [2]]);
  expectGroups([100_000, 103_000, 106_000].map((duration_ms) => item({ ...same, duration_ms })), [[0], [1], [2]], [0, 1, 2]);
});

test("full paths on both servers match by their shared ending", () => {
  expectGroups(
    [item({ path: "/music/Band/Album/1.mp3", title: "One" }), item({ source: "jellyfin", path: "/media/music/Band/Album/1.mp3", title: "Track 1" }),
     item({ source: "jellyfin", path: "/media/music/Other/Album/1.mp3", title: "Track 1", artist: "Other" })],
    [[0, 1], [2]],
  );
  expectGroups(
    [item({ path: "Disc/01.flac", album: "Studio" }),
     item({ source: "jellyfin", path: "/m/X/Disc/01.flac", album: "Acoustic", artist: "Unknown artist", duration_ms: null })],
    [[0], [1]],
  );
});

test("a short path and a title alone are not enough", () => {
  const blank = { artist: "Unknown artist", duration_ms: null, title: "Intro" };
  expectGroups([item({ path: "Disc 1/01.flac", title: "Intro" }), item({ ...blank, source: "jellyfin", path: "/m/X/Disc 1/01.flac" })], [[0], [1]]);
});

test("thousands of files named alike stay quick", () => {
  const pair = (n: number, folder: string, title: string) => (source: string) =>
    item({ source, title, artist: `A${n}`, path: `/m/${n}/${folder}/01.flac`, duration_ms: 100_000 + n });
  const items = Array.from({ length: 15_000 }, (_, n) => ["navidrome", "jellyfin"].map(pair(n, n % 2 ? "CD 1" : "Unknown Artist/Unknown Album", "Intro"))).flat();
  const began = performance.now();
  expect(new Set(cluster(items).track.values()).size).toBe(15_000);
  expect(performance.now() - began).toBeLessThan(5000);
});

test("many albums with the same generic endings still match by their full path", () => {
  const items = Array.from({ length: 90 }, (_, n) => ["navidrome", "jellyfin"].map((source) =>
    item({ source, artist: "Unknown artist", title: "01 Intro", album: null, path: `/${source}/music/Rip ${n}/CD1/Disc/01 Intro.flac` }))).flat();
  expect(new Set(cluster(items).track.values()).size).toBe(90);
});

test("generic folders do not join different songs", () => {
  const folder = "Unknown Artist/Unknown Album/01.mp3";
  const blank = { artist: "Unknown artist", album: null };
  expectGroups([item({ ...blank, title: "Rain", path: `RipA/${folder}` }), item({ ...blank, source: "jellyfin", title: "Snow", duration_ms: 202_000, path: `/m/RipB/${folder}` })], [[0], [1]]);
  expectGroups(
    [item({ title: "One", artist: "A", duration_ms: null, path: "Music/Disc 1/01.flac" }), item({ source: "jellyfin", title: "Two", artist: "B", duration_ms: null, path: "/o/Music/Disc 1/01.flac" })],
    [[0], [1]],
  );
});

test("two songs once stored at one path stay apart whatever the other server says", () => {
  const path = "Band/Album/01.flac";
  const [a, b] = [{ path, title: "One", artist: "A" }, { path, title: "Two", artist: "B" }];
  expectGroups([item(a), item(b), item({ ...a, source: "jellyfin", path: `/m/${path}` })], [[0, 2], [1]]);
  expectGroups([item(a), item(b), item({ source: "jellyfin", title: "01", artist: "Unknown artist", duration_ms: null, path: `/m/${path}` })], [[0], [1], [2]], [2]);
});

test("different performers of one composer's piece stay apart, with and without a third copy", () => {
  const piece = { title: "Prelude No. 1", album: "Bach" };
  const [gould, schiff] = ["J. S. Bach; Glenn Gould", "J. S. Bach; Andras Schiff"];
  expectGroups(
    [item({ ...piece, artist: gould }), item({ ...piece, artist: gould, source: "jellyfin" }), item({ ...piece, artist: schiff, duration_ms: 202_000 }), item({ ...piece, artist: "J. S. Bach" })],
    [[0, 1], [2], [3]], [3],
  );
  expectGroups([item({ title: "Duet (feat. Ann)" }), item({ title: "Duet (feat. Bob)" })], [[0], [1]]);
  expectGroups([item({ title: "Duet (feat. Ann & Bob)" }), item({ source: "jellyfin", title: "Duet", artist: "Band; Ann; Bob" })], [[0, 1]]);
});

test("performers stay apart through paths, ISRCs and album artists too", () => {
  const [ana, ben] = ["Composer; Ana", "Composer; Ben"];
  const path = "Composer/Works/1.mp3";
  for (const duration_ms of [200_000, null]) {
    expectGroups([item({ artist: ana, path, duration_ms }), item({ source: "jellyfin", artist: ben, path: `/m/${path}`, duration_ms })], [[0], [1]]);
  }
  expectGroups([item({ artist: ana, isrc: "i" }), item({ artist: ben, isrc: "i" })], [[0], [1]], [0, 1]);
  expectGroups([item({ album: "One", album_artist: "Glenn Gould" }), item({ album: "Two", album_artist: "Andras Schiff" })], [[0], [1]]);
  // An ID still outranks the album: one live recording can also be on a best-of.
  expectGroups([item({ album: "Live in Paris", mbid: "a" }), item({ album: "Best Of", mbid: "a", source: "jellyfin" })], [[0, 1]]);
});

test("a copy crediting everyone does not bridge two performers", () => {
  const [jane, both, bill] = ["Aurora; Jane", "Aurora; Bill; Jane", "Aurora; Bill"];
  for (const duration_ms of [200_000, null]) {
    for (const link of [{ isrc: "i" }, { path: "a/b/1.mp3" }]) {
      const items = [item({ artist: jane, duration_ms }), item({ artist: both, duration_ms, ...link }), item({ artist: bill, duration_ms, source: "jellyfin", ...link })];
      if (items[2]!.path) items[2]!.path = `/m/${items[2]!.path}`;
      expectGroups(items, [[0], [1, 2]], [0]);
    }
  }
});

test("a version of another length has no say in a match", () => {
  const longer = item({ title: "Dusk (feat. Zed)", artist: "Mira", duration_ms: 260_000 });
  expectGroups([item({ title: "Dusk", artist: "Mira" }), item({ source: "jellyfin", title: "Dusk", artist: "Mira; Gus" }), longer], [[0, 1], [2]]);
  expectGroups([item({ album: null }), item({ source: "jellyfin" }), item({ album: "Live in Paris", duration_ms: 300_000 })], [[0, 1], [2]]);
});

test("one file matches however each server writes its artists", () => {
  const path = "Ann/Duets/1.mp3";
  for (const [a, b] of [["Ann & Bob", "Ann; Bob"], ["Ann, Bob", "Ann; Bob"], ["Ann/Bob", "Ann; Bob"], ["Ann", "Ann; Bob"]]) {
    expectGroups([item({ artist: a!, path }), item({ source: "jellyfin", artist: b!, path: `/m/${path}` })], [[0, 1]]);
  }
});

test("a track placed by its file is not called uncertain", () => {
  const path = "Mira/Dusk/1.mp3";
  expectGroups(
    [item({ artist: "Mira", path }), item({ source: "jellyfin", artist: "Mira", path: `/m/${path}` }), item({ artist: "Mira; Zed", album: "B" }), item({ artist: "Mira; Gus", album: "C" })],
    [[0, 1], [2], [3]],
  );
});

test("a title naming another version is never overruled by a path", () => {
  const path = "Band/Album/1.mp3";
  expectGroups([item({ title: "Drift", path }), item({ source: "jellyfin", title: "Drift (Live)", path: `/m/${path}` })], [[0], [1]]);
});

test("missing halves of two descriptions still meet", () => {
  for (const [a, b] of [[{ album: null }, { duration_ms: null }], [{ duration_ms: null }, { album: null }]]) {
    expectGroups([item(a!), item({ source: "jellyfin", ...b })], [[0, 1]]);
  }
});

test("vague copies of several possible tracks are not joined with each other", () => {
  const vague = { title: "Dawn", album: null, duration_ms: null };
  expectGroups(
    [item({ title: "Dawn", artist: "Band; Ann" }), item({ source: "jellyfin", title: "Dawn", artist: "Band; Bob" }), item(vague), item({ ...vague, source: "jellyfin" })],
    [[0], [1], [2], [3]], [2, 3],
  );
});

test("an intro in a generic folder needs the same album", () => {
  const intro = { title: "Intro", duration_ms: null };
  expectGroups([item({ ...intro, album: "One", path: "/a/One/CD1/Disc/01.flac" }), item({ ...intro, source: "jellyfin", album: "Two", path: "/b/Two/CD1/Disc/01.flac" })], [[0], [1]]);
});

test("thousands of tracks with the same tags stay quick", () => {
  const items = Array.from({ length: 8000 }, (_, n) => item({ title: "Allegro", artist: n % 3 ? "Mozart" : `Mozart; Player ${n % 30}`, album: `Works ${n}` }));
  const began = performance.now();
  cluster(items);
  expect(performance.now() - began).toBeLessThan(1500);
});

test("generic titles without an album match nothing by tags", () => {
  expectGroups([item({ title: "Intro", album: null }), item({ title: "Intro", album: null, source: "jellyfin" })], [[0], [1]]);
});

test("a path match does not stretch how far lengths may differ", () => {
  const path = "Band/Album/1.mp3";
  expectGroups(
    [item({ path, title: "Other", duration_ms: 180_000 }), item({ source: "jellyfin", path: `/m/${path}`, duration_ms: 181_000 }), item({ album: "Two", duration_ms: 184_000 })],
    [[0, 1], [2]], [2],
  );
});

test("a stale title on one server does not pull in the song it names", () => {
  const path = "Band/Album/1.mp3";
  expectGroups([item({ path, title: "Song A" }), item({ source: "jellyfin", path: `/m/${path}`, title: "Song B" }), item({ title: "Song B", duration_ms: 201_000 })],
    [[0, 1], [2]], [2]);
});

test("two items in doubt do not settle each other", () => {
  const vague = { album: null, duration_ms: null };
  expectGroups([item({ duration_ms: 120_000 }), item({ album: "Two", duration_ms: 180_000 }), item(vague), item({ ...vague, source: "jellyfin" })],
    [[0], [1], [2], [3]], [2, 3]);
});

test("generic titles need the same album, and sharps are not punctuation", () => {
  expectGroups([item({ title: "Intro", album: "One" }), item({ title: "Intro", album: "Two" }), item({ title: "Intro", album: "Two", source: "jellyfin" })], [[0], [1, 2]]);
  expectGroups([item({ title: "Prelude in C" }), item({ title: "Prelude in C#" }), item({ title: "Prelude in C♯", source: "jellyfin" })], [[0], [1, 2]]);
});

test("missing titles match only by path", () => {
  const blank = { title: UNKNOWN_TITLE };
  expectGroups([item({ ...blank, path: "a/b/c/1.mp3" }), item({ ...blank, source: "jellyfin", path: "/m/x/b/c/1.mp3" })], [[0], [1]]);
  expectGroups([item({ path: "a/b/1.mp3" }), item({ ...blank, source: "jellyfin", path: "/m/a/b/1.mp3" })], [[0, 1]]);
});

test("two concerts, or a song with live in its name, stay apart", () => {
  expectGroups([item({ album: "Live in Paris" }), item({ album: "Live in London" })], [[0], [1]]);
  expectGroups([item({ title: "Live Forever" }), item({ title: "Live Forever", album: "Live at Wembley" })], [[0], [1]]);
  // The same file without an album tag must not bridge the live and the studio version.
  const path = "Band/Live/1.mp3";
  expectGroups([item({ album: "Live in Paris", path }), item({ source: "jellyfin", album: null, path: `/m/${path}` }), item({ album: "Studio" })], [[0, 1], [2]]);
});

test("only Spotify is looked up by album artist", () => {
  const timed = item({ artist: "Lead", album_artist: "Band" });
  expectGroups([timed, item({ source: "jellyfin", artist: "Band", duration_ms: null })], [[0], [1]]);
});

test("Spotify tracks find the right album, or the only candidate", () => {
  const spotify = { source: "spotify", duration_ms: null };
  expectGroups(
    [item({ album: "One", duration_ms: 200_000 }), item({ album: "Two", duration_ms: 240_000 }), item({ ...spotify, album: "Two" })],
    [[0], [1, 2]],
  );
  expectGroups([item({ album: "One" }), item({ ...spotify, album: "One (Deluxe)" })], [[0, 1]]);
  expectGroups([item({ album: "Live in Paris" }), item({ ...spotify, album: "One" })], [[0], [1]]);
  expectGroups(
    [item({ album: "One", duration_ms: 200_000 }), item({ album: "Two", duration_ms: 240_000 }), item({ ...spotify, album: "Three" })],
    [[0], [1], [2]], [2],
  );
  expectGroups([item({ artist: "Guest", album_artist: "Band" }), item({ ...spotify, artist: "Band" })], [[0, 1]]);
});

test("random mixes of tags group the same way in any order, and never join two recording IDs", () => {
  let state = 11;
  const random = (n: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const pick = <T>(values: T[]): T => values[random(values.length)]!;
  for (let run = 0; run < 20_000; run++) {
    const items = Array.from({ length: 2 + random(8) }, () => item({
      source: pick(["navidrome", "jellyfin", "spotify"]), title: pick(["S", "S (Live)", "T"]), artist: pick(["A", "B", "Unknown artist"]),
      album: pick(["X", "Live in P", null]), duration_ms: pick([null, 100_000, 102_000, 104_000, 106_000]),
      path: pick([null, "A/X/1.mp3", "B/X/1.mp3", "/m/A/X/1.mp3", "X/1.mp3"]), mbid: pick([null, null, "a", "b"]), isrc: pick([null, null, "i", "j"]),
    }));
    const view = (order: number[]) => {
      const { track, uncertain } = cluster(order.map((index, id) => ({ ...items[index]!, id: id + 1 })));
      const groups = [...Map.groupBy(order, (_, id) => track.get(id + 1)!).values()].map((g) => g.sort());
      for (const g of groups) expect(new Set(g.map((index) => items[index]!.mbid).filter(Boolean)).size).toBeLessThan(2);
      return JSON.stringify([groups.map(String).sort(), order.filter((_, id) => uncertain.has(id + 1)).sort()]);
    };
    const order = items.map((_, index) => index);
    expect(view([...order].sort(() => random(3) - 1))).toBe(view(order));
  }
}, 60_000);
