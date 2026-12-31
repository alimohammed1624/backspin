export type ServerKind = "navidrome" | "jellyfin";
export const serverName: Record<ServerKind, string> = { navidrome: "Navidrome", jellyfin: "Jellyfin" };

export interface Setup {
  servers: ServerKind[];
  quickConnect: boolean;
}

export interface Me {
  /** The account this page is for. Sent back with every change. */
  viewer: number;
  /** `current` signed in here. `waiting` has no plays yet, because its plugin has not named this user. */
  accounts: { server: ServerKind; username: string | null; current: boolean; waiting: boolean }[];
  history: { listens: number; skips: number; first: number | null; last: number | null; estimated: number; untimed: number; uncertain: number };
}

export const UNREACHABLE = "backspin cannot be reached";

export class ApiError extends Error {
  /** `reached` is false when backspin did not answer at all. */
  constructor(message: string, readonly signedOut = false, readonly reached = true) {
    super(message);
  }
}

export interface ImportReport {
  added: number;
  known: number;
  moved: number;
  skipped: Record<string, number>;
  unreadable: number;
  adjustedTimes: number;
  maybeIncomplete: boolean;
}

let viewer = "none";
/** Remembers whose page this is. */
export const setViewer = (me: Me | null) => void (viewer = me ? String(me.viewer) : "none");

/** Sends JSON, or a file as it is. */
/** Whose page this is right now. Work with several requests keeps it, so all of them count for one person. */
export const currentViewer = () => viewer;

export async function api<T>(path: string, body?: unknown, as = viewer): Promise<T> {
  let response: Response;
  try {
    // Signing in waits for a music server, and a large history takes a while to upload.
    const signal = AbortSignal.timeout(body === undefined ? 15_000 : body instanceof File ? 15 * 60_000 : 60_000);
    response = await fetch(`/api/${path}`, body === undefined ? { signal } : {
      signal,
      method: "POST",
      headers: {
        "Content-Type": body instanceof File ? "application/octet-stream" : "application/json",
        "X-Backspin-Viewer": as,
      },
      body: body instanceof File ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(UNREACHABLE, false, false);
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(result?.error ?? "Something went wrong", result?.signedOut === true);
  return result as T;
}
