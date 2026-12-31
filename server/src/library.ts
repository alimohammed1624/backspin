import type { Database } from "bun:sqlite";
import type { ServerKind } from "./config.ts";
import { Invalid, type ItemInput, parseItem, plainGuid } from "./ingest.ts";
import { cluster, type Item } from "./match.ts";

/** How a plugin is asked for a track: the ID it had there, if it was ever played there, and its description. */
export interface Wanted {
  id: string | null;
  title: string;
  artist: string;
}

const itemsOf = (db: Database, trackId: number) =>
  db.query<Item & { external_id: string; described_at: number }, [number]>("SELECT * FROM items WHERE track_id = ? ORDER BY described_at DESC, id").all(trackId);

export function wanted(db: Database, trackIds: number[], server: ServerKind): Wanted[] {
  return trackIds.map((trackId) => {
    const items = itemsOf(db, trackId);
    const best = items.find((i) => i.source === server) ?? items.find((i) => i.described_at > 0) ?? items[0]!;
    return { id: best.source === server ? best.external_id : null, title: best.title, artist: best.artist };
  });
}

/** Reads the plugin's candidates for each wanted track. Bad ones are left out. */
export function readCandidates(server: ServerKind, found: unknown, count: number): ItemInput[][] {
  if (!Array.isArray(found) || found.length !== count) throw new Invalid("found must list every wanted track");
  return found.map((list) =>
    (Array.isArray(list) ? list.slice(0, 50) : []).flatMap((value) => {
      try {
        const item = parseItem(value);
        return [server === "jellyfin" ? { ...item, id: plainGuid(item.id) } : item];
      } catch {
        return [];
      }
    }),
  );
}

/** Picks the candidate that is this track, by the same rules as history, or null. */
export function pick(db: Database, trackId: number, server: ServerKind, candidates: ItemInput[]): string | null {
  const known = itemsOf(db, trackId);
  const same = candidates.find((c) => known.some((i) => i.source === server && i.external_id === c.id));
  if (same) return same.id;
  const offset = Math.max(...known.map((i) => i.id)) + 1;
  const items: Item[] = candidates.map((c, n) => ({
    id: offset + n, source: server, title: c.title, artist: c.artist, album_artist: c.albumArtist, album: c.album,
    duration_ms: c.durationMs, path: c.path, mbid: c.mbid, isrc: c.isrc,
  }));
  const { track } = cluster([...known, ...items]);
  const tracks = new Set(known.map((i) => track.get(i.id)));
  const match = items.findIndex((i) => tracks.has(track.get(i.id)));
  return match < 0 ? null : candidates[match]!.id;
}
