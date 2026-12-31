import { expect, test } from "bun:test";
import { countsAsListen, groupPlays, type Observation } from "../src/listens.ts";

const MIN = 60_000;
let id = 0;
const at = (feed: string, lo: number, hi = lo): Observation => ({
  id: ++id, item_id: 1, feed, source_id: `${feed}${lo}`, start_lo: lo, start_hi: hi, ended_at: null, played_ms: null,
});
/** Navidrome history: a time that may be the start or the stop of a 4 minute track. */
const report = (t: number) => at("navidrome-history", t - 4 * MIN, t);
const sizes = (observations: Observation[]) => groupPlays(observations).map((p) => p.length);

test("one play seen by two feeds is one listen", () => {
  expect(sizes([at("navidrome-live", 0), report(4 * MIN)])).toEqual([2]);
  expect(sizes([at("navidrome-live", 0), report(0)])).toEqual([2]);
});

test("two plays in one feed stay two, even at the same moment", () => {
  expect(sizes([at("navidrome-live", 0), at("navidrome-live", 1000)])).toEqual([1, 1]);
});

test("a track on repeat pairs up fully with start or stop times, in any order", () => {
  for (const offset of [0, 4 * MIN]) {
    const plays = [0, 1, 2, 3, 4].flatMap((n) => [at("navidrome-live", n * 4 * MIN), report(n * 4 * MIN + offset)]);
    for (const order of [plays, [...plays].reverse(), [...plays].sort((a, b) => (a.id * 7) % 11 - (b.id * 7) % 11)]) {
      expect(sizes(order)).toEqual([2, 2, 2, 2, 2]);
    }
  }
});

test("plays far apart are separate, and three feeds can agree", () => {
  expect(sizes([at("navidrome-live", 0), report(20 * MIN)])).toEqual([1, 1]);
  expect(sizes([at("jellyfin-live", 0), at("jellyfin-reporting", 5000), at("spotify", 9000)])).toEqual([3]);
});

test("two measured plays are one only if they ran at the same time", () => {
  const measured = (feed: string, start: number, seconds: number) => ({ ...at(feed, start), ended_at: start + seconds * 1000 });
  expect(sizes([measured("navidrome-live", 0, 8), measured("jellyfin-live", 35_000, 8)])).toEqual([1, 1]);
  expect(sizes([measured("navidrome-live", 0, 40), measured("jellyfin-live", 45_000, 40)])).toEqual([1, 1]);
  expect(sizes([measured("navidrome-live", 0, 200), measured("jellyfin-live", 3000, 200)])).toEqual([2]);
  expect(sizes([measured("navidrome-live", 0, 2), measured("jellyfin-live", 1000, 2)])).toEqual([2]);
});

test("switching servers between two plays keeps both", () => {
  const live = { ...at("jellyfin-live", 0), ended_at: 40_000 };
  expect(sizes([live, at("navidrome-history", 49_000, 89_000)])).toEqual([1, 1]);
  expect(sizes([live, at("navidrome-history", 0, 40_000)])).toEqual([2]);
  // One server noticed the start late, but both saw the same play.
  expect(sizes([{ ...at("navidrome-live", 0), ended_at: 180_000 }, { ...at("jellyfin-live", 61_000), ended_at: 180_000 }])).toEqual([2]);
});

test("a paused play still matches a report made when it stopped", () => {
  const paused = { ...at("navidrome-live", 0), ended_at: 14 * MIN };
  expect(sizes([paused, report(14 * MIN)])).toEqual([2]);
  expect(sizes([paused, report(0)])).toEqual([2]);
  expect(sizes([paused, report(16 * MIN)])).toEqual([1, 1]);
});

test("every report in a listen agrees with every other one", () => {
  const observations = [at("navidrome-live", 0), at("jellyfin-live", MIN), at("navidrome-history", 2 * MIN, 3.5 * MIN)];
  for (const play of groupPlays(observations)) {
    expect(Math.max(...play.map((o) => o.start_lo)) - Math.min(...play.map((o) => o.start_hi))).toBeLessThanOrEqual(MIN);
  }
});

test("a very long repeat stays quick and pairs up", () => {
  const began = performance.now();
  for (const [length, gap, offset] of [[2001, 1.5 * MIN, 10_000], [4001, 1.5 * MIN, 8_000], [30_000, MIN, 500]] as const) {
    const plays = Array.from({ length }, (_, n) => [at("navidrome-live", n * gap), at("jellyfin-live", n * gap + offset)]).flat();
    expect(groupPlays(plays)).toHaveLength(length);
  }
  expect(performance.now() - began).toBeLessThan(15_000);
});

test("what counts as a listen", () => {
  expect(countsAsListen(29_999, 200_000)).toBe(false);
  expect(countsAsListen(30_000, 200_000)).toBe(true);
  expect(countsAsListen(20_000, 40_000)).toBe(true);
  expect(countsAsListen(19_000, 40_000)).toBe(false);
  expect(countsAsListen(null, null)).toBe(true);
});
