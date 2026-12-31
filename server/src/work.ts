import type { Database } from "bun:sqlite";
import type { ServerKind } from "./config.ts";
import { Invalid } from "./ingest.ts";
import type { Account } from "./people.ts";

/** Something a plugin should do for one user. Plugins ask for these, because Navidrome's cannot be called. */
export interface Work {
  id: number;
  kind: string;
  user: { id: string } | { key: string };
  [detail: string]: unknown;
}
export interface Answer {
  id: number;
  /** Set when it could not be done, in words for the person who asked. */
  error: string | null;
  result: Record<string, unknown>;
  /** What was asked for. */
  asked: Record<string, unknown>;
}
interface Row {
  id: number;
  server: ServerKind;
  account_id: number;
  kind: string;
  subject: number;
  payload: string;
}
type Handler = (db: Database, subject: number, answer: Answer) => void;

/** A plugin that took work and went quiet has probably restarted. */
const RETAKE_MS = 60_000;
const EXPIRES_MS = 10 * 60_000;
/** Loading a queue twice would restart the music, so it is given up instead of handed out again. */
const ONCE = new Set(["queue-load", "queue-pause"]);
const NO_PLUGIN = { navidrome: "The Navidrome plugin has not recognised you yet. It needs one song that you played to the end there, and then about a minute", jellyfin: "" };
export const NO_ANSWER = "The plugin did not answer. Check that it is running";

export class Workbench {
  private handlers = new Map<string, Handler>();
  private waiting = new Map<ServerKind, Set<() => void>>();

  constructor(private db: Database) {}

  on(kind: string, handler: Handler) {
    this.handlers.set(kind, handler);
  }

  /** Null when a plugin can act for this account, otherwise why not. */
  problem(account: Account): string | null {
    return account.server === "jellyfin" || this.keyOf(account.id) ? null : NO_PLUGIN.navidrome;
  }

  private keyOf(accountId: number): string | null {
    return this.db.query<{ key: string }, [number]>("SELECT key FROM plugin_keys WHERE account_id = ? AND name IS NOT NULL").get(accountId)?.key ?? null;
  }

  /** `subject` is handed back to the handler. New work replaces older work of its kind for the same subject. */
  add(account: Account, kind: string, subject: number, details: Record<string, unknown>) {
    this.db.query("DELETE FROM work WHERE kind = ? AND subject = ?").run(kind, subject);
    this.db
      .query("INSERT INTO work (server, account_id, kind, subject, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(account.server, account.id, kind, subject, JSON.stringify(details), Date.now());
    // After the transaction this may be part of.
    queueMicrotask(() => this.waiting.get(account.server)?.forEach((wake) => wake()));
  }

  finish(server: ServerKind, answers: Answer[]) {
    for (const answer of answers) {
      const row = this.db.query<Row, [number, string]>("SELECT * FROM work WHERE id = ? AND server = ?").get(answer.id, server);
      if (!row) continue; // Replaced or answered already.
      this.db.query("DELETE FROM work WHERE id = ?").run(row.id);
      const handle = this.handlers.get(row.kind);
      try {
        handle?.(this.db, row.subject, { ...answer, asked: JSON.parse(row.payload) });
      } catch (error) {
        if (!(error instanceof Invalid)) throw error;
        handle?.(this.db, row.subject, { ...answer, error: `The plugin sent something unexpected: ${error.message}`, result: {} });
      }
    }
  }

  private expire() {
    const now = Date.now();
    const old = this.db
      .query<Row & { taken_at: number; created_at: number }, [number, number]>("SELECT * FROM work WHERE created_at < ? OR (taken_at > 0 AND taken_at < ?)")
      .all(now - EXPIRES_MS, now - RETAKE_MS)
      .filter((row) => row.created_at < now - EXPIRES_MS || ONCE.has(row.kind));
    if (!old.length) return;
    this.db.transaction(() => {
      for (const row of old) {
        this.db.query("DELETE FROM work WHERE id = ?").run(row.id);
        this.handlers.get(row.kind)?.(this.db, row.subject, { id: row.id, error: NO_ANSWER, result: {}, asked: {} });
      }
    })();
  }

  private take(server: ServerKind): Work[] {
    this.expire();
    const now = Date.now();
    const rows = this.db.query<Row, [string, number]>("SELECT * FROM work WHERE server = ? AND taken_at < ? ORDER BY id LIMIT 5").all(server, now - RETAKE_MS);
    const work: Work[] = [];
    for (const row of rows) {
      const user = server === "jellyfin"
        ? { id: this.db.query<{ user_id: string }, [number]>("SELECT user_id FROM accounts WHERE id = ?").get(row.account_id)!.user_id }
        : { key: this.keyOf(row.account_id) ?? "" };
      if ("key" in user && !user.key) continue; // The plugin cannot see this user at the moment.
      this.db.query("UPDATE work SET taken_at = ? WHERE id = ?").run(now, row.id);
      work.push({ ...JSON.parse(row.payload), id: row.id, kind: row.kind, user });
    }
    return work;
  }

  /** Answers as soon as there is something to do, or with nothing once the time is up. */
  async collect(server: ServerKind, waitMs: number, gone: AbortSignal): Promise<Work[]> {
    const end = Date.now() + waitMs;
    for (;;) {
      const work = gone.aborted ? [] : this.take(server);
      const left = end - Date.now();
      if (work.length || left <= 0 || gone.aborted) return work;
      await new Promise<void>((resolve) => {
        const list = this.waiting.get(server) ?? new Set();
        this.waiting.set(server, list);
        const wake = () => {
          clearTimeout(timer);
          list.delete(wake);
          gone.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        list.add(wake);
        gone.addEventListener("abort", wake);
      });
    }
  }
}

/** Reads what a plugin did since it last asked. */
export function readAnswers(body: any): Answer[] {
  const done = body?.done ?? [];
  if (!Array.isArray(done)) throw new Invalid("done must be a list");
  return done.map((value) => {
    if (!Number.isInteger(value?.id)) throw new Invalid("Each answer needs the id of its work");
    const error = typeof value.error === "string" && value.error ? value.error.slice(0, 300) : null;
    return { id: value.id, error, result: typeof value.result === "object" && value.result !== null ? value.result : {}, asked: {} };
  });
}
