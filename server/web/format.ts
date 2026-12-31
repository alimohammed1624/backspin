/** Days are plain dates such as "2026-06-01", so they are shown as written, whatever the timezone. */
const asDate = (day: string) => new Date(`${day}T12:00:00Z`);
const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(undefined, { timeZone: "UTC", ...options });
const long = format({ day: "numeric", month: "long", year: "numeric" });
const short = format({ day: "numeric", month: "short" });
const month = format({ month: "long", year: "numeric" });

export const showDay = (day: string) => long.format(asDate(day));
export const showShortDay = (day: string) => short.format(asDate(day));
export const showMonth = (day: string) => month.format(asDate(day));
export const showRange = (from: string, to: string) => (from === to ? showDay(from) : long.formatRange(asDate(from), asDate(to)));

export const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function showLength(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 90) return count(minutes, "minute", "minutes");
  const hours = Math.round(minutes / 60);
  return hours < 72 ? count(hours, "hour", "hours") : `${count(Math.round(hours / 24), "day", "days")} and nights`;
}

export const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The viewer's own calendar day. */
export function localDay(time = Date.now()): string {
  const d = new Date(time);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}
export const addDays = (day: string, days: number) => new Date(asDate(day).getTime() + days * 86_400_000).toISOString().slice(0, 10);
