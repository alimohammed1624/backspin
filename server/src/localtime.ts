const formats = new Map<string, Intl.DateTimeFormat>();

export function isTimeZone(zone: string): boolean {
  try {
    return Boolean(new Intl.DateTimeFormat("en", { timeZone: zone }));
  } catch {
    return false;
  }
}

/** How far the zone's clock is ahead of UTC at this moment. */
function offsetAt(time: number, zone: string): number {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hourCycle: "h23", era: "short",
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    });
    formats.set(zone, format);
  }
  const part = Object.fromEntries(format.formatToParts(time).map((p) => [p.type, Number(p.value)])) as Record<string, number>;
  const local = Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!);
  return local - Math.floor(time / 1000) * 1000;
}

/**
 * Turns a clock reading into a moment. `local` is the reading as if it were UTC.
 * A reading that happened twice becomes the first of the two. One that was
 * skipped moves forward by the length of the gap. Both are marked inexact.
 */
export function localToUtc(local: number, zone: string): { time: number; exact: boolean } {
  const before = offsetAt(local - 86_400_000, zone);
  const after = offsetAt(local + 86_400_000, zone);
  const matches = [...new Set([before, after])].map((o) => [local - o, o] as const).filter(([t, o]) => offsetAt(t, zone) === o);
  if (matches.length === 1) return { time: matches[0]![0], exact: true };
  if (matches.length > 1) return { time: Math.min(...matches.map(([t]) => t)), exact: false };
  return { time: local - before, exact: false };
}

const DAY_MS = 86_400_000;

/** Reads clock times in one zone. Quick for many moments, because most days keep one offset. */
export function clockIn(zone: string): (time: number) => number {
  const days = new Map<number, number | null>();
  return (time) => {
    const day = Math.floor(time / DAY_MS);
    let offset = days.get(day);
    if (offset === undefined) {
      const [start, end] = [offsetAt(day * DAY_MS, zone), offsetAt((day + 1) * DAY_MS, zone)];
      days.set(day, (offset = start === end ? start : null));
    }
    return time + (offset ?? offsetAt(time, zone));
  };
}

/** The first moment of a day such as "2026-06-01", or null if there is no such day. */
export function startOfDay(date: string, zone: string): number | null {
  const parts = date.match(/^(\d{4})-(\d\d)-(\d\d)$/);
  if (!parts) return null;
  const local = Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]));
  return new Date(local).toISOString().slice(0, 10) === date ? localToUtc(local, zone).time : null;
}
