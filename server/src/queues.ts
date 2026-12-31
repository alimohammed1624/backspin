import type { Database } from "bun:sqlite";
import type { ServerKind } from "./config.ts";
import { Invalid, type ItemInput, parseItem, plainGuid } from "./ingest.ts";
import { knownAs, pickFrom, readCandidates, type Wanted } from "./library.ts";
import type { Account } from "./people.ts";
import type { Answer, Workbench } from "./work.ts";

export const MAX_QUEUE = 500;
const KEEP_MS = 30 * 60_000;

/** A queue on one device, or the one Navidrome keeps for its apps. */
interface Place {
  id: string;
  name: string;
  playing: boolean;
  /** Whether a queue can be sent here. */
  receives: boolean;
  /** False when the app shared only its current track. */
  whole: boolean;
  changedAt: number | null;
  index: number;
  positionMs: number;
  items: ItemInput[];
}
export interface ShownPlace extends Omit<Place, "items"> {
  server: ServerKind;
  length: number;
  current: { title: string; artist: string } | null;
}
export interface Places {
  places: ShownPlace[];
  /** Servers whose plugin has not answered yet. */
  waiting: ServerKind[];
  problems: { server: ServerKind; error: string }[];
}
export interface MoveState {
  id: string;
  state: "looking" | "sending" | "done" | "failed";
  error: string | null;
  missing: { title: string; artist: string }[];
  /** The track it started with instead, when the current one is missing there. */
  startsWith: string | null;
  canUndo: boolean;
}
interface Queue {
  songs: string[];
  index: number;
  positionMs: number;
}
interface Move extends MoveState {
  personId: number;
  from: Account | null;
  fromPlace: Place | null;
  to: Account;
  toPlace: string;
  /** What was there before. */
  before: Queue | null;
  at: number;
}

export class NotNow extends Error {
  constructor(message: string, readonly playing = false) {
    super(message);
  }
}

function readPlace(server: ServerKind, value: any): Place {
  if (typeof value?.id !== "string" || !Array.isArray(value.items)) throw new Invalid("A place needs an id and items");
  const items = value.items.slice(0, MAX_QUEUE).map((i: unknown) => {
    const item = parseItem(i);
    return server === "jellyfin" ? { ...item, id: plainGuid(item.id) } : item;
  });
  const number = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0);
  return {
    id: value.id, name: String(value.name ?? "").slice(0, 100) || "Unnamed device", playing: value.playing === true, receives: value.receives === true,
    whole: value.whole !== false, changedAt: number(value.changedAt) || null,
    index: Math.min(number(value.index), Math.max(0, items.length - 1)), positionMs: number(value.positionMs), items,
  };
}

/** Carries queues between devices and servers. Kept in memory: a queue from before a restart is no use. */
export class Queues {
  private seen = new Map<number, { at: number; asked: number; places: Place[]; error: string | null }>();
  private moves = new Map<string, Move>();
  private numbers = new Map<number, string>();
  private nextNumber = Date.now();

  constructor(private db: Database, private workbench: Workbench) {
    workbench.on("queue-read", (_, accountId, answer) => this.onRead(accountId, answer));
    workbench.on("queue-find", (_, number, answer) => this.onFound(number, answer));
    workbench.on("queue-load", (_, number, answer) => this.onLoaded(number, answer));
    workbench.on("queue-pause", () => {});
  }

  private account(id: number) {
    return this.db.query<Account, [number]>("SELECT * FROM accounts WHERE id = ?").get(id);
  }

  /** Asks every plugin what is on this person's devices. */
  ask(accounts: Account[]) {
    const now = Date.now();
    for (const account of accounts) {
      const problem = this.workbench.problem(account);
      const old = this.seen.get(account.id);
      if (problem) this.seen.set(account.id, { at: now, asked: 0, places: [], error: problem });
      else {
        this.seen.set(account.id, { at: old?.at ?? 0, asked: now, places: old?.places ?? [], error: null });
        this.workbench.add(account, "queue-read", account.id, {});
      }
    }
  }

  private onRead(accountId: number, answer: Answer) {
    const account = this.account(accountId);
    if (!account) return;
    const list = answer.result.places;
    const places = Array.isArray(list) ? list.map((p) => readPlace(account.server, p)) : [];
    this.seen.set(accountId, { at: Date.now(), asked: 0, places, error: answer.error });
  }

  show(accounts: Account[]): Places {
    const result: Places = { places: [], waiting: [], problems: [] };
    for (const { id, server } of accounts) {
      const seen = this.seen.get(id);
      if (!seen || seen.asked) result.waiting.push(server);
      if (seen?.error) result.problems.push({ server, error: seen.error });
      for (const { items, ...place } of seen?.places ?? []) {
        const current = items[place.index];
        result.places.push({ ...place, server, length: items.length, current: current ? { title: current.title, artist: current.artist } : null });
      }
    }
    return result;
  }

  private place(account: Account, id: string): Place {
    const place = this.seen.get(account.id)?.places.find((p) => p.id === id);
    if (!place) throw new NotNow("That device is no longer there. Refresh and try again");
    return place;
  }

  /** Throws NotNow with `playing` set if the target is playing and `interrupt` was not given. */
  move(from: Account, fromId: string, to: Account, toId: string, interrupt: boolean): MoveState {
    const [source, target] = [this.place(from, fromId), this.place(to, toId)];
    if (!source.items.length) throw new NotNow("There is no queue on that device");
    if (!target.receives) throw new NotNow("That device cannot receive a queue");
    if (target.playing && !interrupt) throw new NotNow("That device is playing something", true);
    const move = this.newMove(to, target, from, source);
    if (from.server === to.server) {
      this.send(move, { songs: source.items.map((i) => i.id), index: source.index, positionMs: source.positionMs });
    } else {
      const tracks: Wanted[] = source.items.map((item) => {
        const there = knownAs(this.db, from.server, item).find((i) => i.source === to.server);
        return { id: there?.external_id ?? null, title: item.title, artist: item.artist };
      });
      this.workbench.add(to, "queue-find", this.numberOf(move), { tracks });
    }
    return this.showMove(move);
  }

  private newMove(to: Account, target: Place, from: Account | null, source: Place | null): Move {
    const now = Date.now();
    for (const [id, m] of this.moves) if (m.at < now - KEEP_MS) this.moves.delete(id);
    for (const [n, id] of this.numbers) if (!this.moves.has(id)) this.numbers.delete(n);
    const before = target.items.length ? { songs: target.items.map((i) => i.id), index: target.index, positionMs: target.positionMs } : null;
    const move: Move = {
      id: crypto.randomUUID(), state: "looking", error: null, missing: [], startsWith: null, canUndo: false,
      personId: to.person_id, from, fromPlace: source, to, toPlace: target.id, before, at: now,
    };
    this.moves.set(move.id, move);
    this.numbers.set(++this.nextNumber, move.id);
    return move;
  }
  private numberOf(move: Move): number {
    return [...this.numbers].find(([, id]) => id === move.id)![0];
  }
  private byNumber(number: number): Move | undefined {
    return this.moves.get(this.numbers.get(number) ?? "");
  }

  private send(move: Move, queue: Queue) {
    move.state = "sending";
    this.workbench.add(move.to, "queue-load", this.numberOf(move), { place: move.toPlace, ...queue });
  }

  private onFound(number: number, answer: Answer) {
    const move = this.byNumber(number);
    if (!move?.fromPlace || !move.from) return;
    if (answer.error) return this.fail(move, answer.error);
    const { items, index, positionMs } = move.fromPlace;
    const candidates = readCandidates(move.to.server, answer.result.found, items.length);
    const songs: string[] = [];
    let start: { index: number; positionMs: number } | null = null;
    items.forEach((item, n) => {
      const song = pickFrom(knownAs(this.db, move.from!.server, item), move.to.server, candidates[n]!);
      if (!song) return void move.missing.push({ title: item.title, artist: item.artist });
      // Without the current track, the next one that is there starts from its beginning.
      if (!start && n >= index) {
        start = { index: songs.length, positionMs: n === index ? positionMs : 0 };
        if (n !== index) move.startsWith = item.title;
      }
      songs.push(song);
    });
    if (!songs.length || !start) return this.fail(move, "The rest of this queue is not on that server");
    this.send(move, { songs, ...(start as { index: number; positionMs: number }) });
  }

  private onLoaded(number: number, answer: Answer) {
    const move = this.byNumber(number);
    if (!move) return;
    if (answer.error) return this.fail(move, answer.error);
    move.state = "done";
    move.canUndo = move.before !== null;
    // The music has moved, so the old device should not go on as well.
    if (move.from?.server === "jellyfin" && move.fromPlace?.playing) {
      this.workbench.add(move.from, "queue-pause", number, { place: move.fromPlace.id });
    }
  }

  private fail(move: Move, error: string) {
    move.state = "failed";
    move.error = error;
  }

  private showMove({ id, state, error, missing, startsWith, canUndo }: Move): MoveState {
    return { id, state, error, missing, startsWith, canUndo };
  }

  moveState(personId: number, id: string): MoveState | null {
    const move = this.moves.get(id);
    return move && move.personId === personId ? this.showMove(move) : null;
  }

  /** Puts back what was on the target before. */
  undo(personId: number, id: string): MoveState {
    const move = this.moves.get(id);
    if (!move || move.personId !== personId || !move.canUndo) throw new NotNow("There is nothing to put back");
    move.canUndo = false;
    const target: Place = { id: move.toPlace, name: "", playing: false, receives: true, whole: true, changedAt: null, index: 0, positionMs: 0, items: [] };
    const back = this.newMove(move.to, target, null, null);
    this.send(back, move.before!);
    return this.showMove(back);
  }
}
