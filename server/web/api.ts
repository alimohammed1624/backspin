export type ServerKind = "navidrome" | "jellyfin";
export const serverName: Record<ServerKind, string> = { navidrome: "Navidrome", jellyfin: "Jellyfin" };

export interface Setup {
  servers: ServerKind[];
  quickConnect: boolean;
}

export interface Me {
  accounts: { server: ServerKind; username: string | null }[];
  history: { listens: number; skips: number; first: number | null; last: number | null; estimated: number; uncertain: number };
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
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
    throw new ApiError("backspin cannot be reached", 0);
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(result?.error ?? "Something went wrong", response.status);
  return result as T;
}
