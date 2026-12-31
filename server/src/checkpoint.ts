import { Database } from "bun:sqlite";

// Runs in a worker. Moves finished writes from SQLite's log into the database
// file, which waits for the disk several times. Nobody else has to wait with it.
declare const self: Worker;

self.onmessage = ({ data: path }: MessageEvent<string>) => {
  const db = new Database(path);
  db.run("PRAGMA busy_timeout = 5000");
  setInterval(() => {
    try {
      db.run("PRAGMA wal_checkpoint(PASSIVE)");
    } catch (error) {
      console.error("Could not tidy the database log:", error);
    }
  }, 30_000);
};
