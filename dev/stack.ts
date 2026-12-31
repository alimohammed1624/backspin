#!/usr/bin/env bun
// Starts or removes a private Navidrome, Jellyfin and backspin with generated music.
//   bun dev/stack.ts up   [--name backspin-dev] [--port 14680] [--plugins]
//   bun dev/stack.ts down [--name backspin-dev]
// --plugins also builds and installs the real plugins, for dev/plugins.ts.
// Ports used: backspin on --port, Navidrome on +1, Jellyfin on +2.
import { $ } from "bun";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2), allowPositionals: true,
  options: { name: { type: "string", default: "backspin-dev" }, port: { type: "string", default: "14680" }, plugins: { type: "boolean", default: false } },
});
const name = values.name!;
const port = Number(values.port);
if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || !Number.isInteger(port)) throw new Error("Bad --name or --port");

const work = join(import.meta.dir, ".stacks", name);
const music = join(work, "music");
const compose = ["docker", "compose", "-p", name, "-f", join(import.meta.dir, "compose.yml")];
const env = {
  ...process.env, MUSIC_DIR: music,
  BACKSPIN_PORT: String(port), NAVIDROME_PORT: String(port + 1), JELLYFIN_PORT: String(port + 2),
};
const navidrome = `http://127.0.0.1:${port + 1}`;
const jellyfin = `http://127.0.0.1:${port + 2}`;
const users = [["sam", "sam-demo"], ["alex", "alex-demo"]] as const;

interface Track { artist: string; album: string; n: number; title: string; seconds: number; mbid?: string }
const tracks: Track[] = [
  { artist: "Paper Lanterns", album: "Harbour Lights", n: 1, title: "Slow Tide", seconds: 95, mbid: "11111111-1111-4111-8111-111111111111" },
  { artist: "Paper Lanterns", album: "Harbour Lights", n: 2, title: "Ferry Song", seconds: 130 },
  { artist: "Paper Lanterns", album: "Harbour Lights", n: 3, title: "Intro", seconds: 40 },
  { artist: "Paper Lanterns", album: "Live at the Pier", n: 1, title: "Slow Tide (Live)", seconds: 121 },
  { artist: "Björk Ásdís", album: "Norður", n: 1, title: "Snjór", seconds: 75 },
  { artist: "Björk Ásdís", album: "Norður", n: 2, title: "Ferry Song", seconds: 88 },
  { artist: "夜のラジオ", album: "東京", n: 1, title: "がんばれ", seconds: 62 },
  { artist: "Tyler & The Keys", album: "Greatest Hits", n: 1, title: "Intro", seconds: 41 },
  { artist: "Tyler & The Keys", album: "Greatest Hits", n: 2, title: "What's Left?", seconds: 101 },
  { artist: "Tyler & The Keys", album: "Greatest Hits", n: 3, title: "Night Bus feat. Paper Lanterns", seconds: 77 },
];

async function generateMusic() {
  for (const [i, t] of tracks.entries()) {
    const file = join(music, t.artist, t.album, `${String(t.n).padStart(2, "0")} ${t.title.replaceAll("?", "_")}.mp3`);
    if (existsSync(file)) continue;
    mkdirSync(dirname(file), { recursive: true });
    const tags = {
      title: t.title, artist: t.artist, album_artist: t.artist, album: t.album, track: String(t.n),
      date: "2024", genre: i % 2 ? "Folk" : "Electronic", ...(t.mbid ? { "MusicBrainz Release Track Id": t.mbid } : {}),
    };
    const partial = `${file}.part.mp3`;
    await $`ffmpeg -v error -y -f lavfi -i ${`sine=frequency=${180 + i * 35}:duration=${t.seconds}`} -af volume=0.1 -b:a 64k -id3v2_version 3 ${Object.entries(tags).flatMap(([k, v]) => ["-metadata", `${k}=${v}`])} ${partial}`;
    renameSync(partial, file);
  }
}

async function until<T>(what: string, check: () => Promise<T | null | undefined | false>, seconds = 120): Promise<T> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const result = await check().catch(() => null);
    if (result) return result;
    await Bun.sleep(1000);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function send(url: string, body?: unknown, headers: Record<string, string> = {}, method = "POST"): Promise<any> {
  const response = await fetch(url, {
    method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url} gave ${response.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function installNavidromePlugin() {
  const run = (...args: string[]) => $`docker exec ${name}-navidrome-1 ${args}`.quiet();
  const config = JSON.stringify({ url: "http://backspin:4680", token: "dev-navidrome-token-0000000000" });
  await run("mkdir", "-p", "/data/plugins");
  await $`docker cp -q ${join(import.meta.dir, "../plugins/navidrome/dist/backspin.ndp")} ${name}-navidrome-1:/data/plugins/`.quiet();
  await run("/app/navidrome", "plugin", "rescan");
  await run("/app/navidrome", "plugin", "edit", "backspin", "--all-users", "--config", config);
  await run("/app/navidrome", "plugin", "enable", "backspin");
  await $`docker restart -t 3 ${name}-navidrome-1`.quiet();
  await until("Navidrome", async () => (await fetch(`${navidrome}/ping`)).ok);
}

async function installJellyfinPlugin() {
  const container = `${name}-jellyfin-1`;
  const folder = "/config/plugins/backspin_0.1.0.0";
  const settings = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<PluginConfiguration><Url>http://backspin:4680</Url>" +
    "<Token>dev-jellyfin-token-00000000000</Token></PluginConfiguration>\n";
  await Bun.write(join(work, "Backspin.xml"), settings);
  await $`docker exec ${container} mkdir -p ${folder} /config/plugins/configurations`.quiet();
  await $`docker cp -q ${join(import.meta.dir, "../plugins/jellyfin/dist")}/. ${container}:${folder}/`.quiet();
  await $`docker cp -q ${join(work, "Backspin.xml")} ${container}:/config/plugins/configurations/Backspin.xml`.quiet();
  await $`docker restart -t 5 ${container}`.quiet();
  await until("Jellyfin", async () => (await fetch(`${jellyfin}/System/Info/Public`)).ok && (await fetch(`${jellyfin}/health`)).ok);
}

async function setUpNavidrome() {
  await until("Navidrome", async () => (await fetch(`${navidrome}/ping`)).ok);
  const [admin, ...others] = users;
  await send(`${navidrome}/auth/createAdmin`, { username: admin[0], password: admin[1] }).catch(() => {});
  const { token } = await send(`${navidrome}/auth/login`, { username: admin[0], password: admin[1] });
  const auth = { "X-ND-Authorization": `Bearer ${token}` };
  const existing: any[] = await send(`${navidrome}/api/user`, undefined, auth, "GET");
  for (const [userName, password] of others) {
    if (existing.some((u) => u.userName === userName)) continue;
    await send(`${navidrome}/api/user`, { userName, name: userName, password, isAdmin: false }, auth);
  }
  await until("Navidrome's scan", async () => (await send(`${navidrome}/api/song`, undefined, auth, "GET")).length >= tracks.length);
  if (values.plugins) await installNavidromePlugin();
}

async function setUpJellyfin() {
  const client = 'MediaBrowser Client="dev", Device="dev", DeviceId="dev-stack", Version="1"';
  const info = await until("Jellyfin", async () => {
    const response = await fetch(`${jellyfin}/System/Info/Public`);
    return response.ok ? ((await response.json()) as any) : null;
  });
  const [admin, ...others] = users;
  if (!info.StartupWizardCompleted) {
    const auth = { Authorization: client };
    // Jellyfin drops connections while it swaps its loading page for the real server.
    await until("Jellyfin's setup", async () => {
      await send(`${jellyfin}/Startup/Configuration`, { UICulture: "en-US", MetadataCountryCode: "US", PreferredMetadataLanguage: "en" }, auth);
      return true;
    });
    await until("Jellyfin's first user", async () => send(`${jellyfin}/Startup/User`, undefined, auth, "GET"));
    await send(`${jellyfin}/Startup/User`, { Name: admin[0], Password: admin[1] }, auth);
    await send(`${jellyfin}/Startup/Complete`, undefined, auth);
  }
  const { AccessToken } = await send(`${jellyfin}/Users/AuthenticateByName`, { Username: admin[0], Pw: admin[1] }, { Authorization: client });
  const auth = { Authorization: `${client}, Token="${AccessToken}"` };
  const existing: any[] = await send(`${jellyfin}/Users`, undefined, auth, "GET");
  for (const [Name, Password] of others) {
    if (!existing.some((u) => u.Name === Name)) await send(`${jellyfin}/Users/New`, { Name, Password }, auth);
  }
  const folders: any[] = await send(`${jellyfin}/Library/VirtualFolders`, undefined, auth, "GET");
  if (!folders.length) {
    await send(
      `${jellyfin}/Library/VirtualFolders?name=Music&collectionType=music&paths=${encodeURIComponent("/media/music")}&refreshLibrary=true`,
      {
        LibraryOptions: {
          EnableInternetProviders: false,
          // Made-up music must not be looked up anywhere.
          TypeOptions: ["MusicArtist", "MusicAlbum", "Audio"].map((Type) => ({ Type, MetadataFetchers: [], ImageFetchers: [] })),
        },
      }, auth,
    );
  }
  // Items are listed before their tags and length have been read.
  let checks = 0;
  await until("Jellyfin's scan", async () => {
    // The first scan sometimes ends without finding anything.
    if (++checks % 20 === 0) await send(`${jellyfin}/Library/Refresh`, undefined, auth);
    const { Items } = await send(`${jellyfin}/Items?Recursive=true&IncludeItemTypes=Audio`, undefined, auth, "GET");
    return Items.filter((i: any) => i.RunTimeTicks).length >= tracks.length;
  });
  if (values.plugins) await installJellyfinPlugin();
}

switch (positionals[0]) {
  case "up": {
    await Promise.all([generateMusic(), ...(values.plugins ? ["navidrome", "jellyfin"] : []).map((p) => $`${join(import.meta.dir, "../plugins", p, "build.sh")}`.quiet())]);
    await $`${compose} up -d --build --quiet-pull`.env(env).quiet();
    await Promise.all([
      setUpNavidrome(), setUpJellyfin(),
      until("backspin", async () => (await fetch(`http://127.0.0.1:${port}/api/health`)).ok),
    ]);
    console.log(`backspin   http://127.0.0.1:${port}\nNavidrome  ${navidrome}\nJellyfin   ${jellyfin}`);
    console.log(`Logins on both servers: ${users.map((u) => u.join(" / ")).join(", ")}`);
    break;
  }
  case "down":
    await $`${compose} down -v --rmi local`.env(env).quiet();
    rmSync(work, { recursive: true, force: true });
    console.log(`Removed ${name}`);
    break;
  default:
    console.error("Usage: bun dev/stack.ts up|down [--name NAME] [--port PORT]");
    process.exit(1);
}
