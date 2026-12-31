import { Database } from "bun:sqlite";
import { open } from "node:fs/promises";

/** Append only: released entries must never change. */
const MIGRATIONS = [
  `
  -- revision goes up whenever accounts are connected or disconnected.
  CREATE TABLE persons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL REFERENCES persons(id),
    server TEXT NOT NULL,
    -- Null while only the plugin has mentioned this user.
    user_id TEXT,
    username TEXT,
    -- Secret left in this user's own Navidrome account at sign-in. The plugin key that finds it is theirs.
    marker TEXT UNIQUE,
    UNIQUE (server, user_id)
  );
  CREATE INDEX accounts_person ON accounts(person_id);

  -- Navidrome hides user IDs from plugins, so its plugin makes a key per user.
  -- name is the username it last reported for that key, for display. Null once the key is gone.
  CREATE TABLE plugin_keys (
    server TEXT NOT NULL,
    key TEXT NOT NULL,
    account_id INTEGER REFERENCES accounts(id),
    name TEXT,
    PRIMARY KEY (server, key)
  );
  CREATE INDEX plugin_keys_account ON plugin_keys(account_id);

  -- A session belongs to the account that signed in, and follows it when accounts are disconnected.
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    expires_at INTEGER NOT NULL
  );

  -- One row per track as a source describes it. track_id groups rows that are the same recording.
  CREATE TABLE items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    external_id TEXT NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album_artist TEXT,
    album TEXT,
    duration_ms INTEGER,
    path TEXT,
    mbid TEXT,
    isrc TEXT,
    -- When this description was true. A newer one replaces it, whatever order they arrive in.
    described_at INTEGER NOT NULL,
    track_id INTEGER,
    uncertain INTEGER NOT NULL DEFAULT 0,
    UNIQUE (source, external_id)
  );
  CREATE INDEX items_track ON items(track_id);

  -- What an item can be matched by, so a new track is compared only with related ones.
  CREATE TABLE item_keys (
    key TEXT NOT NULL,
    item_id INTEGER NOT NULL REFERENCES items(id),
    PRIMARY KEY (key, item_id)
  ) WITHOUT ROWID;
  CREATE INDEX item_keys_item ON item_keys(item_id);

  -- What a source reported. Never edited. scope keeps source IDs apart between owners.
  CREATE TABLE observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL REFERENCES persons(id),
    account_id INTEGER REFERENCES accounts(id),
    item_id INTEGER NOT NULL REFERENCES items(id),
    feed TEXT NOT NULL,
    scope TEXT NOT NULL,
    source_id TEXT NOT NULL,
    start_lo INTEGER NOT NULL,
    start_hi INTEGER NOT NULL,
    ended_at INTEGER,
    played_ms INTEGER,
    client TEXT,
    device TEXT,
    received_at INTEGER NOT NULL,
    UNIQUE (feed, scope, source_id)
  );
  CREATE INDEX observations_person_item ON observations(person_id, item_id);
  CREATE INDEX observations_item ON observations(item_id);
  CREATE INDEX observations_account ON observations(account_id);

  -- Derived from observations and safe to rebuild.
  CREATE TABLE listens (
    id INTEGER PRIMARY KEY,
    person_id INTEGER NOT NULL REFERENCES persons(id),
    track_id INTEGER NOT NULL,
    item_id INTEGER NOT NULL REFERENCES items(id),
    started_at INTEGER NOT NULL,
    played_ms INTEGER,
    estimated INTEGER NOT NULL,
    counted INTEGER NOT NULL,
    feeds TEXT NOT NULL
  );
  CREATE INDEX listens_person_time ON listens(person_id, started_at);
  CREATE INDEX listens_person_track ON listens(person_id, track_id);
  CREATE INDEX listens_track ON listens(track_id);
  `,
];

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  // SQLite would wait for the disk on every write, and everyone else with it. See flushToDisk.
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
  const { user_version: version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  if (version > MIGRATIONS.length) {
    throw new Error("This database was written by a newer version of backspin");
  }
  for (let i = version; i < MIGRATIONS.length; i++) {
    db.transaction(() => {
      db.run(MIGRATIONS[i]!);
      db.run(`PRAGMA user_version = ${i + 1}`);
    }).immediate();
  }
  return db;
}

/**
 * Waits until everything written so far would survive a power cut. A slow disk
 * holds up only the request that calls this, because the wait is off the main thread.
 */
export async function flushToDisk(db: Database): Promise<void> {
  if (db.filename === ":memory:" || !db.filename) return;
  const log = await open(`${db.filename}-wal`, "r+");
  try {
    await log.datasync();
  } finally {
    await log.close();
  }
}

/** Takes over SQLite's housekeeping for a running service. See checkpoint.ts. */
export function checkpointInBackground(db: Database) {
  db.run("PRAGMA wal_autocheckpoint = 0");
  // The bundled service has it next to main.js, as JavaScript.
  const file = import.meta.url.endsWith(".js") ? "./checkpoint.js" : "./checkpoint.ts";
  const worker = new Worker(new URL(file, import.meta.url).href);
  // Missing from the types: lets the service stop without waiting for the worker.
  (worker as unknown as { unref(): void }).unref();
  worker.postMessage(db.filename);
}
