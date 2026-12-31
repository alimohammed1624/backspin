import type { Database } from "bun:sqlite";
import type { ServerKind } from "./config.ts";
import { rebuildListens } from "./listens.ts";

export interface Account {
  id: number;
  person_id: number;
  server: ServerKind;
  user_id: string | null;
  username: string | null;
}

export class LinkConflict extends Error {}

function newPerson(db: Database): number {
  return Number(db.query("INSERT INTO persons (created_at) VALUES (?)").run(Date.now()).lastInsertRowid);
}

/**
 * Finds or creates the account a server is talking about. Navidrome callbacks
 * give only a username, so an account can exist before its user ID is known.
 */
export function resolveAccount(db: Database, server: ServerKind, user: { id: string | null; name: string | null }): Account {
  const byId = db.query<Account, [string, string]>("SELECT * FROM accounts WHERE server = ? AND user_id = ?");
  const byName = db.query<Account, [string, string]>("SELECT * FROM accounts WHERE server = ? AND username = ?");
  const named = user.name === null ? null : byName.get(server, user.name);
  if (user.id === null) {
    if (named) return named;
  } else {
    const known = byId.get(server, user.id);
    if (known) {
      if (user.name !== null && known.username !== user.name) {
        // Renamed. Plays may already have arrived under the new name.
        if (named && named.id !== known.id) {
          if (named.user_id === null) absorbAccount(db, named, known);
          else db.query("UPDATE accounts SET username = NULL WHERE id = ?").run(named.id);
        }
        db.query("UPDATE accounts SET username = ? WHERE id = ?").run(user.name, known.id);
      }
      return byId.get(server, user.id)!;
    }
    if (named?.user_id === null) {
      db.query("UPDATE accounts SET user_id = ? WHERE id = ?").run(user.id, named.id);
      return byId.get(server, user.id)!;
    }
    // The name now belongs to a different user.
    if (named) db.query("UPDATE accounts SET username = NULL WHERE id = ?").run(named.id);
  }
  const { lastInsertRowid } = db
    .query("INSERT INTO accounts (person_id, server, user_id, username) VALUES (?, ?, ?, ?)")
    .run(newPerson(db), server, user.id, user.name);
  return db.query<Account, [number]>("SELECT * FROM accounts WHERE id = ?").get(Number(lastInsertRowid))!;
}

export function accountsOf(db: Database, personId: number): Account[] {
  return db.query<Account, [number]>("SELECT * FROM accounts WHERE person_id = ? ORDER BY server").all(personId);
}

function tracksWhere(db: Database, column: "person_id" | "account_id", id: number): number[] {
  return db
    .query<{ t: number }, [number]>(
      `SELECT DISTINCT i.track_id t FROM observations o JOIN items i ON i.id = o.item_id WHERE o.${column} = ?`,
    )
    .all(id)
    .map((r) => r.t);
}

function absorbAccount(db: Database, from: Account, into: Account) {
  const tracks = tracksWhere(db, "account_id", from.id);
  db.query("UPDATE OR IGNORE observations SET account_id = ?1, person_id = ?2, scope = ?3 WHERE account_id = ?4").run(
    into.id, into.person_id, `account:${into.id}`, from.id,
  );
  db.query("DELETE FROM observations WHERE account_id = ?").run(from.id);
  db.query("DELETE FROM accounts WHERE id = ?").run(from.id);
  rebuildListens(db, into.person_id, tracks);
  if (from.person_id !== into.person_id) {
    rebuildListens(db, from.person_id, tracks);
    removeIfEmpty(db, from.person_id);
  }
}

function removeIfEmpty(db: Database, personId: number) {
  const used = db
    .query("SELECT 1 FROM accounts WHERE person_id = ?1 UNION ALL SELECT 1 FROM observations WHERE person_id = ?1 LIMIT 1")
    .get(personId);
  if (used) return;
  db.query("DELETE FROM sessions WHERE person_id = ?").run(personId);
  db.query("DELETE FROM persons WHERE id = ?").run(personId);
}

/** Moves everything the account's person owns to `personId`. The caller has checked both logins. */
export function linkAccount(db: Database, personId: number, account: Account) {
  const from = account.person_id;
  if (from === personId) return;
  const mine = new Set(accountsOf(db, personId).map((a) => a.server));
  if (accountsOf(db, from).some((a) => mine.has(a.server))) {
    throw new LinkConflict("Each person can connect one account per server");
  }
  const tracks = tracksWhere(db, "person_id", from);
  db.query("UPDATE accounts SET person_id = ? WHERE person_id = ?").run(personId, from);
  db.query("UPDATE observations SET person_id = ? WHERE person_id = ? AND account_id IS NOT NULL").run(personId, from);
  // Uploaded history has no account. Skip rows both people had uploaded.
  db.query("UPDATE OR IGNORE observations SET person_id = ?1, scope = ?2 WHERE person_id = ?3").run(
    personId, `person:${personId}`, from,
  );
  db.query("DELETE FROM observations WHERE person_id = ?").run(from);
  db.query("DELETE FROM listens WHERE person_id = ?").run(from);
  rebuildListens(db, personId, tracks);
  removeIfEmpty(db, from);
}

/** Gives the account back its own separate history. Uploaded history stays with this person. */
export function unlinkAccount(db: Database, personId: number, server: ServerKind): boolean {
  const accounts = accountsOf(db, personId);
  const account = accounts.find((a) => a.server === server);
  if (!account || accounts.length < 2) return false;
  const tracks = tracksWhere(db, "account_id", account.id);
  const separate = newPerson(db);
  db.query("UPDATE accounts SET person_id = ? WHERE id = ?").run(separate, account.id);
  db.query("UPDATE observations SET person_id = ? WHERE account_id = ?").run(separate, account.id);
  rebuildListens(db, personId, tracks);
  rebuildListens(db, separate, tracks);
  return true;
}
