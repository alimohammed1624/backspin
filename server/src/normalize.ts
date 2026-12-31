/** Comparison key for a name: ignores case, accents and punctuation, keeps every script. */
export function normalize(text: string): string {
  const base = text
    .normalize("NFKD")
    // Latin accents only: removing all marks would change Japanese and Indic words.
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "");
  const words = base.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
  // Names made only of symbols still need a key of their own.
  return words || text.trim().toLowerCase();
}

const FEATURING = /\s*[([]\s*(?:feat\.?|ft\.?|featuring)\s[^)\]]*[)\]]|\s+(?:feat\.|ft\.|featuring)\s.+?(?=\s-\s|$)/gi;
const REMASTER =
  /\s*(?:-\s+|[([]\s*)(?:\d{4}\s+)?(?:digital(?:ly)?\s+)?remaster(?:ed)?(?:\s+version)?(?:\s+\d{4})?\s*[)\]]?\s*$/i;

/**
 * Drops guest credits and remaster labels, which name the same performance.
 * Words such as "live" or "remix" stay, so those versions get a different key.
 */
export function titleKey(title: string): string {
  const stripped = title.replace(FEATURING, "").replace(REMASTER, "").trim();
  return normalize(stripped || title);
}

export function artistKey(artist: string): string {
  const primary = artist.split(/\s+(?:feat\.?|ft\.?|featuring)\s+|\s*;\s*|\s+[•/]\s+/i)[0]!.trim();
  return normalize(primary || artist);
}

const ALTERNATE = /\b(?:live|unplugged|acoustic|remix(?:es|ed)?|demos?|instrumentals?|karaoke|sessions?)\b/g;

/** Kinds of alternate version named by an album title, such as "live". */
export function alternateKinds(album: string | null): string {
  return [...new Set(normalize(album ?? "").match(ALTERNATE) ?? [])].sort().join(" ");
}
