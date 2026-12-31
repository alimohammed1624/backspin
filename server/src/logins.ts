import type { Config, ServerKind } from "./config.ts";

export interface Identity {
  id: string;
  name: string;
  /** Navidrome only: signs requests as this user. Kept for the sign-in request, never stored. */
  subsonic?: string;
}

export const MARKER_PREFIX = "backspin:";

export class LoginFailed extends Error {
  constructor(message: string, readonly status: 401 | 409 | 429 | 502) {
    super(message);
  }
}

const TIMEOUT_MS = 10_000;
const QUICK_CONNECT_TIMEOUT_MS = 1500;
const QUICK_CONNECT_CACHE_MS = 60_000;
const NAMES = { navidrome: "Navidrome", jellyfin: "Jellyfin" } as const;

const jellyfinHeader = (deviceId: string, token?: string) =>
  `MediaBrowser Client="backspin", Device="backspin", DeviceId="${deviceId}", Version="0.1.0"` +
  (token ? `, Token="${token}"` : "");

export class Logins {
  private pending = new Map<string, { secret: string; deviceId: string; expires: number }>();

  constructor(private config: Config) {}

  private async call(server: ServerKind, path: string, init: RequestInit = {}, timeout = TIMEOUT_MS): Promise<Response> {
    const target = this.config.servers[server];
    if (!target) throw new LoginFailed(`${NAMES[server]} is not set up here`, 409);
    let response: Response;
    try {
      response = await fetch(target.url + path, { ...init, redirect: "error", signal: AbortSignal.timeout(timeout) });
    } catch {
      throw new LoginFailed(`${NAMES[server]} cannot be reached`, 502);
    }
    if (response.status === 429) throw new LoginFailed("Too many attempts. Wait a minute and try again", 429);
    if (response.status >= 500) throw new LoginFailed(`${NAMES[server]} had a problem signing you in`, 502);
    return response;
  }

  private async identity(response: Response, read: (body: any) => { id: unknown; name: unknown }): Promise<Identity> {
    if (!response.ok) throw new LoginFailed("Wrong username or password", 401);
    const { id, name } = read(await response.json().catch(() => null));
    if (typeof id !== "string" || !id || typeof name !== "string" || !name) {
      throw new LoginFailed("The server sent an unexpected answer", 502);
    }
    return { id, name };
  }

  async password(server: ServerKind, username: string, password: string): Promise<Identity> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (server === "navidrome") {
      const response = await this.call(server, "/auth/login", {
        method: "POST", headers, body: JSON.stringify({ username, password }),
      });
      let subsonic: string | undefined;
      const identity = await this.identity(response, (b) => {
        if (typeof b?.subsonicToken === "string" && typeof b?.subsonicSalt === "string") {
          const login = { u: String(b.username), t: b.subsonicToken, s: b.subsonicSalt };
          subsonic = new URLSearchParams({ ...login, v: "1.16.1", c: "backspin", f: "json" }).toString();
        }
        return { id: b?.id, name: b?.username };
      });
      return { ...identity, subsonic };
    }
    const deviceId = crypto.randomUUID();
    headers.Authorization = jellyfinHeader(deviceId);
    const response = await this.call(server, "/Users/AuthenticateByName", {
      method: "POST", headers, body: JSON.stringify({ Username: username, Pw: password }),
    });
    return this.finishJellyfin(response, deviceId);
  }

  /**
   * Leaves a secret where only this user, and the plugin acting for them, can see
   * it: the comment of a bookmark at the very start of a song. The plugin removes it.
   */
  async leaveMarker(subsonic: string, marker: string): Promise<void> {
    const ask = async (request: string) => {
      const response = await this.call("navidrome", `/rest/${request}&${subsonic}`);
      const answer = ((await response.json().catch(() => null)) as any)?.["subsonic-response"];
      if (answer?.status !== "ok") throw new Error(`Navidrome refused ${request.split("?")[0]}`);
      return answer;
    };
    const bookmarks: any[] = (await ask("getBookmarks?")).bookmarks?.bookmark ?? [];
    // Markers from earlier sign-ins are no longer valid. They stay if the plugin is not running yet.
    for (const old of bookmarks.filter((b) => String(b?.comment).startsWith(MARKER_PREFIX))) {
      await ask(`deleteBookmark?${new URLSearchParams({ id: String(old.entry?.id) })}`);
    }
    const taken = new Set(bookmarks.map((b) => b?.entry?.id));
    const songs: any[] = (await ask("getRandomSongs?size=50")).randomSongs?.song ?? [];
    const song = songs.find((s) => !taken.has(s.id));
    if (!song) throw new Error("Navidrome has no song without a bookmark");
    await ask(`createBookmark?${new URLSearchParams({ id: song.id, position: "0", comment: MARKER_PREFIX + marker })}`);
  }

  /** Reads who signed in, then ends the Jellyfin session this created. */
  private async finishJellyfin(response: Response, deviceId: string): Promise<Identity> {
    let token: unknown;
    const identity = await this.identity(response, (b) => {
      token = b?.AccessToken;
      return { id: b?.User?.Id, name: b?.User?.Name };
    });
    if (typeof token === "string") {
      await this.call("jellyfin", "/Sessions/Logout", {
        method: "POST", headers: { Authorization: jellyfinHeader(deviceId, token) },
      }).catch(() => {});
    }
    return identity;
  }

  private quickConnect: { answer: Promise<boolean>; until: number } | null = null;

  /** Every page load asks this, so an unreachable Jellyfin must not hold it up for long. */
  quickConnectEnabled(): Promise<boolean> {
    if (!this.config.servers.jellyfin) return Promise.resolve(false);
    if (!this.quickConnect || this.quickConnect.until < Date.now()) {
      const answer = this.call("jellyfin", "/QuickConnect/Enabled", {}, QUICK_CONNECT_TIMEOUT_MS)
        .then(async (response) => response.ok && (await response.json()) === true)
        .catch(() => false);
      this.quickConnect = { answer, until: Date.now() + QUICK_CONNECT_CACHE_MS };
    }
    return this.quickConnect.answer;
  }

  async startQuickConnect(): Promise<{ id: string; code: string }> {
    const now = Date.now();
    for (const [id, p] of this.pending) if (p.expires < now) this.pending.delete(id);
    if (this.pending.size >= 100) throw new LoginFailed("Too many attempts. Wait a minute and try again", 429);
    const deviceId = crypto.randomUUID();
    const response = await this.call("jellyfin", "/QuickConnect/Initiate", {
      method: "POST", headers: { Authorization: jellyfinHeader(deviceId) },
    });
    const body: any = response.ok ? await response.json().catch(() => null) : null;
    if (typeof body?.Secret !== "string" || typeof body?.Code !== "string") {
      throw new LoginFailed("Quick Connect is not available", 409);
    }
    const id = crypto.randomUUID();
    this.pending.set(id, { secret: body.Secret, deviceId, expires: now + 10 * 60_000 });
    return { id, code: body.Code };
  }

  /** Null while the code is still waiting for approval. */
  async finishQuickConnect(id: string): Promise<Identity | null> {
    const pending = this.pending.get(id);
    if (!pending || pending.expires < Date.now()) throw new LoginFailed("This code has expired", 409);
    const state = await this.call("jellyfin", `/QuickConnect/Connect?secret=${encodeURIComponent(pending.secret)}`);
    if (!state.ok) {
      this.pending.delete(id);
      throw new LoginFailed("This code has expired", 409);
    }
    if (((await state.json().catch(() => null)) as any)?.Authenticated !== true) return null;
    if (!this.pending.delete(id)) throw new LoginFailed("This code was already used", 409);
    const response = await this.call("jellyfin", "/Users/AuthenticateWithQuickConnect", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: jellyfinHeader(pending.deviceId) },
      body: JSON.stringify({ Secret: pending.secret }),
    });
    return this.finishJellyfin(response, pending.deviceId);
  }
}
