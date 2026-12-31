export type ServerKind = "navidrome" | "jellyfin";

export interface Config {
  port: number;
  dataDir: string;
  webDir: string;
  secureCookies: boolean;
  /** Take the caller's address from the X-Forwarded-For header a reverse proxy adds. */
  behindProxy: boolean;
  servers: Partial<Record<ServerKind, { url: string; token: string }>>;
}

const MIN_TOKEN_LENGTH = 24;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const servers: Config["servers"] = {};
  for (const kind of ["navidrome", "jellyfin"] as const) {
    const prefix = `BACKSPIN_${kind.toUpperCase()}`;
    const url = env[`${prefix}_URL`];
    if (!url) continue;
    if (!/^https?:\/\//.test(url) || !URL.canParse(url)) {
      throw new Error(`${prefix}_URL must be an http or https address`);
    }
    const token = env[`${prefix}_TOKEN`] ?? "";
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(`${prefix}_TOKEN must have at least ${MIN_TOKEN_LENGTH} characters`);
    }
    servers[kind] = { url: url.replace(/\/+$/, ""), token };
  }
  if (!servers.navidrome && !servers.jellyfin) {
    throw new Error("Set BACKSPIN_NAVIDROME_URL, BACKSPIN_JELLYFIN_URL, or both");
  }
  if (servers.navidrome && servers.navidrome.token === servers.jellyfin?.token) {
    throw new Error("BACKSPIN_NAVIDROME_TOKEN and BACKSPIN_JELLYFIN_TOKEN must differ");
  }
  const port = Number(env.BACKSPIN_PORT ?? 4680);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("BACKSPIN_PORT is not a valid port");
  return {
    port,
    dataDir: env.BACKSPIN_DATA_DIR ?? "./data",
    webDir: env.BACKSPIN_WEB_DIR ?? new URL("../dist/web", import.meta.url).pathname,
    secureCookies: (env.BACKSPIN_PUBLIC_URL ?? "").startsWith("https://"),
    behindProxy: env.BACKSPIN_BEHIND_PROXY === "true",
    servers,
  };
}
