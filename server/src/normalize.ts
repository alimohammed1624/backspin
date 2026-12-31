/** Remembers results, because regrouping asks for the same names again and again. */
function remember(work: (text: string) => string): (text: string) => string {
  const seen = new Map<string, string>();
  return (text) => {
    let result = seen.get(text);
    if (result === undefined) {
      if (seen.size >= 200_000) seen.clear();
      seen.set(text, (result = work(text)));
    }
    return result;
  };
}

/** Comparison key for a name: ignores case, accents and punctuation, keeps every script. */
export const normalize = remember((text) => {
  const base = text
    .normalize("NFKD")
    // Accents on Latin letters only. In other scripts these marks make different letters.
    .replace(/(\p{Script=Latin})[\u0300-\u036f]+/gu, "$1")
    .normalize("NFC")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "");
  const words = base.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
  // Names made only of symbols still need a key of their own.
  return words || text.trim().toLowerCase();
});

const FEATURING =
  /\s*[([]\s*(?:feat\.?|ft\.?|featuring)\s[^)\]]*[)\]]|\s+(?:feat\.|ft\.|featuring)\s.+?(?=\s-\s|\s*[([]|$)/gi;
const REMASTER =
  /\s*(?:-\s+|[([]\s*)(?:\d{4}\s+)?(?:digital(?:ly)?\s+)?remaster(?:ed)?(?:\s+version)?(?:\s+\d{4})?\s*[)\]]?\s*$/i;

/**
 * Drops guest credits and remaster labels, which name the same performance.
 * Words such as "live" or "remix" stay, so those versions get a different key.
 */
export const titleKey = remember((title) => {
  const stripped = title.replace(FEATURING, "").replace(REMASTER, "").trim();
  return normalize(stripped || title);
});

const NOBODY = new Set(["", "unknown", "unknown artist", "various", "various artists", "va"]);

/** Null when the name says nothing about who made the track. */
export function artistKey(artist: string | null): string | null {
  const key = primaryArtist(artist ?? "");
  return NOBODY.has(key) ? null : key;
}
const primaryArtist = remember((artist) => {
  const primary = artist.split(/\s+(?:feat\.?|ft\.?|featuring)\s+|\s*;\s*|\s+[•/]\s+/i)[0]!.trim();
  return normalize(primary || artist);
});

const ALTERNATE =
  /\b(?:live|(?:in|en) concert|en (?:vivo|directo)|ao vivo|unplugged|acoustic|orchestral|a ?cappella|remix(?:es|ed)?|demos?|instrumentals?|karaoke|sessions?)\b/g;

/** Kinds of alternate version named by a title or its album, such as "live". */
export const alternateKinds = remember((text) => [...new Set(normalize(text).match(ALTERNATE) ?? [])].sort().join(" "));
