export type ServerKind = "navidrome" | "jellyfin";
export const serverName: Record<ServerKind, string> = { navidrome: "Navidrome", jellyfin: "Jellyfin" };

export interface Setup {
  servers: ServerKind[];
  quickConnect: boolean;
}

export interface Me {
  /** `current` signed in here. `waiting` has no plays yet, because its plugin has not named this user. */
  accounts: { server: ServerKind; username: string | null; current: boolean; waiting: boolean }[];
  history: { listens: number; skips: number; first: number | null; last: number | null; estimated: number; uncertain: number };
}

export class ApiError extends Error {
  constructor(message: string, readonly signedOut = false) {
    super(message);
  }
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/${path}`, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError("backspin cannot be reached");
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(result?.error ?? "Something went wrong", result?.signedOut === true);
  return result as T;
}
