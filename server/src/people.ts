import type { Database } from "bun:sqlite";
import type { ServerKind } from "./config.ts";
import { rebuildListens } from "./listens.ts";

export interface Account {
  id: number;
  person_id: number;
  server: ServerKind;
  user_id: string | null;
  username: string | null;
  marker: string | null;
}

/** Changes whenever this person's accounts do. */
export function revisionOf(db: Database, personId: number): string {
  const { revision } = db.query<{ revision: number }, [number]>("SELECT revision FROM persons WHERE id = ?").get(personId)!;
  return `${personId}:${revision}`;
}
const revise = (db: Database, personId: number) => db.query("UPDATE persons SET revision = revision + 1 WHERE id = ?").run(personId);

export class LinkConflict extends Error {}

function newPerson(db: Database): number {
  return Number(db.query("INSERT INTO persons (created_at) VALUES (?)").run(Date.now()).lastInsertRowid);
}

export const accountById = (db: Database, id: number) => db.query<Account, [number]>("SELECT * FROM accounts WHERE id = ?").get(id)!;

function newAccount(db: Database, server: ServerKind, userId: string | null, username: string | null): Account {
  const { lastInsertRowid } = db
    .query("INSERT INTO accounts (person_id, server, user_id, username) VALUES (?, ?, ?, ?)")
    .run(newPerson(db), server, userId, username);
  return accountById(db, Number(lastInsertRowid));
}

const findByUserId = (db: Database, server: ServerKind, userId: string) =>
  db.query<Account, [string, string]>("SELECT * FROM accounts WHERE server = ? AND user_id = ?").get(server, userId);

export type PluginUser = { id: string; name: string | null } | { key: string };

/** The account a play belongs to. A username is never enough: it can be reused by someone else. */
export function accountForPlay(db: Database, server: ServerKind, user: PluginUser): Account {
  if ("id" in user) return findByUserId(db, server, user.id) ?? newAccount(db, server, user.id, user.name);
  const known = db
    .query<{ account_id: number | null }, [string, string]>("SELECT account_id FROM plugin_keys WHERE server = ? AND key = ?")
    .get(server, user.key);
  if (known?.account_id) return accountById(db, known.account_id);
  const account = newAccount(db, server, null, null);
  db.query(
    `INSERT INTO plugin_keys (server, key, account_id) VALUES (?1, ?2, ?3)
     ON CONFLICT (server, key) DO UPDATE SET account_id = ?3`,
  ).run(server, user.key, account.id);
  return account;
}

export interface ReportedUser {
  key: string;
  name: string;
  markers: string[];
}

/** Records the users a plugin sees now, and attaches each key whose user holds a sign-in marker. */
export function updatePluginUsers(db: Database, server: ServerKind, users: ReportedUser[]) {
  // This arrives every minute and is nearly always the same. Do not write to the disk for that.
  const known = db.query<{ key: string; name: string }, [string]>("SELECT key, name FROM plugin_keys WHERE server = ? AND name IS NOT NULL").all(server);
  const names = new Map(known.map((k) => [k.key, k.name]));
  if (users.length === names.size && users.every((u) => !u.markers.length && names.get(u.key) === u.name)) return;

  db.query("UPDATE plugin_keys SET name = NULL WHERE server = ?").run(server);
  const save = db.query(
    "INSERT INTO plugin_keys (server, key, name) VALUES (?1, ?2, ?3) ON CONFLICT (server, key) DO UPDATE SET name = ?3",
  );
  const byMarker = db.query<Account, [string, string]>("SELECT * FROM accounts WHERE server = ? AND marker = ?");
  for (const { key, name, markers } of users) {
    save.run(server, key, name);
    for (const marker of markers) {
      const account = byMarker.get(server, marker);
      if (account) attachKey(db, key, account);
    }
  }
  db.query(
    `UPDATE accounts SET username = k.name FROM plugin_keys k
     WHERE k.account_id = accounts.id AND k.server = ? AND k.name IS NOT NULL AND accounts.username IS NOT k.name`,
  ).run(server);
}

function attachKey(db: Database, key: string, account: Account) {
  const { account_id } = db
    .query<{ account_id: number | null }, [string, string]>("SELECT account_id FROM plugin_keys WHERE server = ? AND key = ?")
    .get(account.server, key)!;
  const holder = account_id === null || account_id === account.id ? null : accountById(db, account_id);
  // Never take a key from someone who has proved it is theirs.
  if (holder && holder.user_id !== null) return;
  db.query("UPDATE plugin_keys SET account_id = ? WHERE server = ? AND key = ?").run(account.id, account.server, key);
  if (holder) absorbAccount(db, holder, account);
  db.query("UPDATE accounts SET marker = NULL WHERE id = ?").run(account.id);
}

/** The account that just proved its login. */
export function accountForLogin(db: Database, server: ServerKind, user: { id: string; name: string }): Account {
  const known = findByUserId(db, server, user.id);
  if (!known) return newAccount(db, server, user.id, user.name);
  db.query("UPDATE accounts SET username = ? WHERE id = ?").run(user.name, known.id);
  return accountById(db, known.id);
}

/** Remembers a new secret to look for in this account. */
export function newMarker(db: Database, account: Account): string {
  const marker = crypto.randomUUID();
  db.query("UPDATE accounts SET marker = ? WHERE id = ?").run(marker, account.id);
  return marker;
}

export function accountsOf(db: Database, personId: number): Account[] {
  return db.query<Account, [number]>("SELECT * FROM accounts WHERE person_id = ? ORDER BY server").all(personId);
}

/** True while the Navidrome plugin has no current user attached to this account, so new plays cannot be recognised. */
export function awaitsPlugin(db: Database, account: Account): boolean {
  return (
    account.server === "navidrome" &&
    !db.query("SELECT 1 FROM plugin_keys WHERE account_id = ? AND name IS NOT NULL").get(account.id)
  );
}

function tracksWhere(db: Database, column: "person_id" | "account_id", id: number): number[] {
  return db
    .query<{ t: number }, [number]>(
      `SELECT DISTINCT i.track_id t FROM observations o JOIN items i ON i.id = o.item_id WHERE o.${column} = ?`,
    )
    .all(id)
    .map((r) => r.t);
}

/** Merges an account that only the plugin knew into the one that signed in. */
function absorbAccount(db: Database, from: Account, into: Account) {
  const tracks = tracksWhere(db, "account_id", from.id);
  db.query("UPDATE plugin_keys SET account_id = ? WHERE account_id = ?").run(into.id, from.id);
  db.query("UPDATE OR IGNORE observations SET account_id = ?1, person_id = ?2, scope = ?3 WHERE account_id = ?4").run(
    into.id, into.person_id, `account:${into.id}`, from.id,
  );
  db.query("DELETE FROM observations WHERE account_id = ?").run(from.id);
  db.query("DELETE FROM accounts WHERE id = ?").run(from.id);
  rebuildListens(db, into.person_id, tracks);
  rebuildListens(db, from.person_id, tracks);
  removeIfEmpty(db, from.person_id);
}

function removeIfEmpty(db: Database, personId: number) {
  const used = db
    .query("SELECT 1 FROM accounts WHERE person_id = ?1 UNION ALL SELECT 1 FROM observations WHERE person_id = ?1 LIMIT 1")
    .get(personId);
  if (!used) db.query("DELETE FROM persons WHERE id = ?").run(personId);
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
  revise(db, personId);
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
  revise(db, personId);
  return true;
}
