import { Database } from "bun:sqlite";

/** Append only: released entries must never change. */
const MIGRATIONS = [
  `
  CREATE TABLE persons (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL);

  CREATE TABLE accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL REFERENCES persons(id),
    server TEXT NOT NULL,
    user_id TEXT,
    username TEXT COLLATE NOCASE,
    UNIQUE (server, user_id)
  );
  CREATE INDEX accounts_name ON accounts(server, username);
  CREATE INDEX accounts_person ON accounts(person_id);

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    person_id INTEGER NOT NULL REFERENCES persons(id),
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
    track_id INTEGER,
    uncertain INTEGER NOT NULL DEFAULT 0,
    UNIQUE (source, external_id)
  );
  CREATE INDEX items_track ON items(track_id);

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
  `,
];

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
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
