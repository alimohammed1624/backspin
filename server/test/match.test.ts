import { expect, test } from "bun:test";
import { cluster, type Item } from "../src/match.ts";
import { artistKey, normalize, titleKey } from "../src/normalize.ts";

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
  expect(titleKey("Remastered")).toBe("remastered");
  expect(artistKey("Band feat. Guest")).toBe("band");
  expect(artistKey("AC/DC")).toBe("ac dc");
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
     item({ ...intro, artist: "A x", source: "jellyfin", path: "/m/A/Greatest Hits/01 Intro.flac" })],
    [[0, 2], [1]],
  );
  expectGroups(
    [item({ ...intro, artist: "A", path: "A/Greatest Hits/01 Intro.flac" }),
     item({ ...intro, artist: "B", path: "B/Greatest Hits/01 Intro.flac" }),
     item({ ...intro, artist: "C", source: "jellyfin", path: "/m/C/Greatest Hits/01 Intro.flac" })],
    [[0], [1], [2]],
  );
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
