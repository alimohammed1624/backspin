import type { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { openDatabase } from "../src/db.ts";
import { ingest } from "../src/ingest.ts";
import { clockIn, startOfDay } from "../src/localtime.ts";
import { rewind } from "../src/rewind.ts";

let db: Database;
let id = 0;
beforeEach(() => void (db = openDatabase(":memory:")));

/** Plays on a day, one every four minutes from noon UTC unless an hour is given. */
function play(artist: string, on: string, times = 1, { title = `${artist} song`, hour = 12, seconds = 180, album = `${artist} album`, key = "sam" } = {}) {
  const start = Date.parse(on) + hour * 3_600_000;
  const plays = Array.from({ length: times }, (_, n) => ({
    feed: "live", id: `p${++id}`, user: { key }, startedAt: start + n * 240_000, endedAt: start + n * 240_000 + seconds * 1000, playedMs: seconds * 1000,
    item: { id: `${artist}/${title}/${album}`, title, artist, album, durationMs: 200_000 },
  }));
  expect(ingest(db, "navidrome", { plays }).rejected).toEqual([]);
}
const look = (from: string, to: string, zone = "UTC", person = 1) => {
  const end = startOfDay(new Date(Date.parse(to) + 86_400_000).toISOString().slice(0, 10), zone)!;
  return rewind(db, person, { from, to, start: startOfDay(from, zone)!, end, zone });
};

test("totals and top lists cover exactly the chosen days, skips apart", () => {
  play("A", "2026-03-01", 3);
  play("B", "2026-03-31", 2, { hour: 23 });
  play("A", "2026-04-01", 5, { hour: 0 });
  play("C", "2026-03-10", 4, { seconds: 10 });
  const r = look("2026-03-01", "2026-03-31");
  expect(r.totals).toEqual({ listens: 5, playedMs: 5 * 180_000, estimated: 0, untimed: 0, skips: 4, artists: 2, tracks: 2 });
  expect(r.top.artists.map((a) => [a.name, a.listens])).toEqual([["A", 3], ["B", 2]]);
  expect(r.top.albums[0]).toEqual({ name: "A album", by: "A", listens: 3, playedMs: 540_000 });
  expect(r.days).toBe(31);
});

test("days and hours follow the viewer's timezone, through clock changes", () => {
  play("A", "2026-03-31", 1, { hour: 23 });
  expect(look("2026-04-01", "2026-04-01", "Europe/Berlin").totals.listens).toBe(1);
  expect(look("2026-04-01", "2026-04-01", "UTC").totals.listens).toBe(0);
  const { record } = look("2026-04-01", "2026-04-01", "Europe/Berlin");
  expect(record.grooves[0]!.hours[1]).toBe(1);
  const clock = clockIn("Europe/Berlin");
  for (let t = Date.UTC(2026, 9, 24, 20); t < Date.UTC(2026, 9, 26); t += 1_800_000) {
    const shown = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit" }).format(t);
    expect(new Date(clock(t)).toISOString().slice(11, 16)).toBe(shown);
  }
});

test("a period with nothing in it is empty, not an error", () => {
  expect(look("2026-01-01", "2026-01-31").knownSince).toBeNull();
  play("A", "2026-03-01");
  const r = look("2020-01-01", "2020-01-31");
  expect([r.totals.listens, r.knownSince, r.previous, r.discoveries]).toEqual([0, "2026-03-01", undefined, undefined]);
});

test("a quiet week gets no comparison, discoveries or eras", () => {
  play("A", "2026-03-02", 3);
  const r = look("2026-03-01", "2026-03-07");
  expect(Object.keys(r).sort()).toEqual(["days", "from", "knownSince", "record", "to", "top", "totals"]);
});

test("compares with the period just before, if that is fully known", () => {
  play("A", "2026-01-01");
  play("A", "2026-02-02", 12);
  play("B", "2026-02-10", 2);
  play("B", "2026-03-10", 14);
  play("A", "2026-03-11", 2);
  const { previous } = look("2026-03-01", "2026-03-31");
  expect(previous).toMatchObject({ from: "2026-01-29", to: "2026-02-28", listens: 14 });
  expect(previous!.risers).toEqual([{ name: "B", before: 2, now: 14 }]);
  expect(previous!.fallers).toEqual([{ name: "A", before: 12, now: 2 }]);
  expect(look("2026-01-15", "2026-02-28").previous).toBeUndefined();
});

test("discoveries need earlier history, and comebacks a long absence", () => {
  play("Old", "2025-01-10", 6);
  play("Steady", "2025-12-20", 6);
  play("Old", "2026-03-05", 4);
  play("Steady", "2026-03-05", 3);
  play("New", "2026-03-06", 5);
  const r = look("2026-03-01", "2026-03-31");
  expect(r.discoveries).toEqual({ artists: 1, tracks: 1, favourites: [{ name: "New", on: "2026-03-06", listens: 5 }] });
  expect(r.comebacks).toEqual([{ name: "Old", awayDays: 418, on: "2026-03-05", listens: 4 }]);
  expect(look("2025-01-01", "2025-01-31").discoveries).toBeUndefined();
});

test("an obsession is one track many times within a week", () => {
  for (const day of ["01", "03", "05", "07"]) play("A", `2026-03-${day}`, 2);
  for (const month of ["01", "02", "03", "04"]) play("B", `2026-${month}-20`, 3);
  const { obsessions } = look("2026-01-01", "2026-06-30");
  expect(obsessions).toEqual([{ name: "A song", by: "A", listens: 8, from: "2026-03-01", to: "2026-03-07" }]);
});

test("eras join months in a row, and only those", () => {
  for (const month of ["01", "02", "03"]) play("A", `2026-${month}-05`, 20);
  for (const month of ["05", "06"]) play("B", `2026-${month}-05`, 30);
  play("A", "2026-06-20", 5);
  const { eras } = look("2026-01-01", "2026-12-31");
  expect(eras!.map((e) => [e.name, e.from, e.to, e.listens])).toEqual([["A", "2026-01-05", "2026-03-05", 60], ["B", "2026-05-05", "2026-06-05", 60]]);
  // A month that belonged to nobody ends an era.
  db = openDatabase(":memory:");
  for (const month of ["01", "03"]) play("A", `2025-${month}-05`, 50);
  play("A", "2025-02-05", 2);
  expect(look("2025-01-01", "2025-12-31").eras!.map((e) => [e.from, e.to, e.share])).toEqual([["2025-01-05", "2025-01-05", 1], ["2025-03-05", "2025-03-05", 1]]);
});

test("days hold where clocks change at midnight, and new music needs 30 calendar days", () => {
  // Newfoundland set its clocks back at 00:01 on 1 November 2009.
  play("A", "2009-10-31", 1, { hour: 12 });
  play("A", "2009-11-01", 1, { hour: 2.51 });
  play("A", "2009-11-01", 1, { hour: 12 });
  const zone = "America/St_Johns";
  const days = ["2009-10-31", "2009-11-01"].map((day) => look(day, day, zone));
  expect(days.reduce((sum, r) => sum + r.totals.listens, 0)).toBe(3);
  for (const r of days) expect(r.record.grooves[0]!.hours.reduce((a, b) => a + b)).toBe(r.totals.listens);
  play("Old", "2026-03-10", 1);
  play("New", "2026-04-09", 1);
  expect(look("2026-04-09", "2026-04-09", "Europe/Berlin").discoveries?.artists).toBe(1);
});

test("the record gets wider grooves for longer periods, and counts every listen once", () => {
  play("A", "2024-02-29", 3);
  play("A", "2026-12-31", 2, { hour: 23 });
  for (const [from, to, unit, grooves] of [
    ["2024-02-01", "2024-02-29", "day", 29], ["2024-01-01", "2024-12-31", "week", 53], ["2024-02-10", "2026-12-31", "month", 35], ["2015-06-01", "2026-12-31", "year", 12],
  ] as const) {
    const r = look(from, to);
    expect([r.record.unit, r.record.grooves.length]).toEqual([unit, grooves]);
    expect(r.record.grooves.flatMap((g) => g.hours).reduce((a, b) => a + b)).toBe(r.totals.listens);
    expect(r.record.grooves[0]!.from).toBe(from);
  }
});

test("guests count for the main artist, and one person never sees another's plays", () => {
  play("Band; Guest", "2026-03-01", 2, { title: "Duet" });
  play("Band", "2026-03-01", 1);
  play("Secret", "2026-03-01", 9, { key: "alex" });
  const r = look("2026-03-01", "2026-03-01");
  expect(r.top.artists.map((a) => [a.name, a.listens])).toEqual([["Band", 3]]);
  expect(r.top.tracks[0]!.by).toBe("Band, Guest");
});
