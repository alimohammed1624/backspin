/** Remembers results, because regrouping asks for the same names again and again. */
function remember<T>(work: (text: string) => T): (text: string) => T {
  const seen = new Map<string, T>();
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
    // "Prelude in C#" is another piece than "Prelude in C".
    .replace(/\b([a-g]) ?[#♯]/g, "$1 sharp ")
    .replace(/\b([a-g]) ?♭/g, "$1 flat ")
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "");
  const words = base.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
  // Names made only of symbols still need a key of their own.
  return words || text.trim().toLowerCase();
});

/** Finds guest credits. The names are in one of the two groups. */
const FEATURING =
  /\s*[([]\s*(?:feat\.?|ft\.?|featuring)\s([^)\]]*)[)\]]|\s+(?:feat\.|ft\.|featuring)\s(.+?)(?=\s-\s|\s*[([]|$)/gi;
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

export const UNKNOWN_TITLE = "Unknown title";

/** Titles that many albums use for different tracks. */
const GENERIC = /^(?:intro(?:duction)?|outro|interludes?|skits?|prelude|overture|untitled|hidden track|bonus track|track \d+|\d+)$/;
export const isGenericTitle = (title: string) => GENERIC.test(titleKey(title));

/** Null when the name says nothing about who made the track. */
export function artistKey(artist: string | null): string | null {
  const key = primaryArtist(artist ?? "");
  return NOBODY.has(key) ? null : key;
}
const primaryArtist = remember((artist) => {
  const primary = artist.split(/\s+(?:feat\.?|ft\.?|featuring)\s+|\s*;\s*|\s+[•/]\s+/i)[0]!.trim();
  return normalize(primary || artist);
});

const JOINING_WORDS = new Set(["and", "the", "feat", "ft", "featuring", "with", "various", "artists", "unknown", "artist"]);
const creditsOf = remember((json) => {
  const [artist, albumArtist, title] = JSON.parse(json) as [string, string, string];
  const guests = [...title.matchAll(FEATURING)].map((m) => m[1] ?? m[2] ?? "");
  return new Set([artist, albumArtist, ...guests].flatMap((name) => normalize(name).split(" ")).filter((w) => w && !JOINING_WORDS.has(w)));
});

/** Every name word credited on a track, wherever the names are written. */
export const creditWords = (i: { artist: string; album_artist: string | null; title: string }): Set<string> =>
  creditsOf(JSON.stringify([i.artist, i.album_artist ?? "", i.title]));

const ALTERNATE =
  /\b(?:live|(?:in|en) concert|en (?:vivo|directo)|ao vivo|unplugged|acoustic|orchestral|a ?cappella|remix(?:es|ed)?|mixes|edits?|extended|dub|mono|demos?|instrumentals?|karaoke|sessions?)\b/;

/** Words in a title that name another version of the song, such as "live". */
export const titleVersion = remember((title: string) =>
  [...new Set(titleKey(title).match(new RegExp(ALTERNATE.source, "g")) ?? [])].sort().join(" "));

/**
 * Which version of its songs an album stands for. Ordinary albums share one
 * answer. Live, remix and similar albums each have their own, because two
 * concerts are two recordings. Null when the album is not known.
 */
export function albumVersion(album: string | null): string | null {
  if (!album) return null;
  const name = normalize(album);
  return ALTERNATE.test(name) ? name : "";
}
