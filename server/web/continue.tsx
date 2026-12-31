import { useEffect, useRef, useState } from "preact/hooks";
import type { MoveState, Places, ShownPlace } from "../src/queues.ts";
import { api, ApiError, serverName } from "./api.ts";
import { count } from "./format.ts";

const clock = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
const ago = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
function since(time: number): string {
  const minutes = Math.round((time - Date.now()) / 60_000);
  if (minutes > -60) return ago.format(Math.min(0, minutes), "minute");
  return minutes > -60 * 36 ? ago.format(Math.round(minutes / 60), "hour") : ago.format(Math.round(minutes / 1440), "day");
}
const keyOf = (p: ShownPlace) => `${p.server}/${p.id}`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function ContinueView({ onSignedOut }: { onSignedOut: (error: Error) => void }) {
  const [found, setFound] = useState<Places | null>(null);
  const [error, setError] = useState("");
  const [moving, setMoving] = useState("");
  const [result, setResult] = useState<{ move: MoveState; to: ShownPlace; undone: boolean } | null>(null);
  const open = useRef(true);
  const turn = useRef(0);

  const guard = (e: unknown) => {
    if (!open.current) return;
    if (e instanceof ApiError && e.signedOut) onSignedOut(e);
    else setError((e as Error).message);
  };
  const look = async () => {
    const mine = ++turn.current;
    setError("");
    try {
      let places = await api<Places>("queues", {});
      // Plugins usually answer within seconds, but a busy server can take a while.
      for (let n = 0; n < 180 && open.current && mine === turn.current; n++) {
        setFound(places);
        if (!places.waiting.length) break;
        await pause(500);
        places = await api<Places>("queues");
      }
      if (open.current && mine === turn.current && places.waiting.length) {
        setError(`${places.waiting.map((s) => serverName[s]).join(" and ")} did not answer. Check that the plugin is running, then look again.`);
      }
    } catch (e) {
      guard(e);
    }
  };
  useEffect(() => {
    void look();
    return () => {
      open.current = false;
      turn.current++;
    };
  }, []);

  /** True if nothing happened because the target has started playing. */
  const follow = async (start: Promise<MoveState>, to: ShownPlace, undone: boolean): Promise<boolean> => {
    let move = await start;
    while (open.current && (move.state === "looking" || move.state === "sending")) {
      await pause(400);
      move = await api<MoveState>(`queues/move?id=${move.id}`);
    }
    if (move.playing) return true;
    if (move.state === "failed") throw new Error(move.error ?? "That did not work");
    if (open.current) setResult({ move, to, undone });
    return false;
  };
  const run = async (key: string, work: () => Promise<void>) => {
    if (moving) return;
    setMoving(key);
    setError("");
    setResult(null);
    try {
      await work();
      void look();
    } catch (e) {
      guard(e);
    } finally {
      if (open.current) setMoving("");
    }
  };
  const move = (from: ShownPlace, to: ShownPlace) =>
    run(`${keyOf(from)}>${keyOf(to)}`, async () => {
      const ends = { from: { server: from.server, id: from.id }, to: { server: to.server, id: to.id } };
      const ask = () => confirm(`${to.name} is playing. Replace what it plays?`);
      if (to.playing && !ask()) return;
      const send = (interrupt: boolean) => follow(api<MoveState>("queues/move", { ...ends, interrupt }), to, false);
      // It may have started since this page last looked.
      if ((await send(to.playing)) && open.current && ask()) await send(true);
    });
  const undo = ({ move, to }: NonNullable<typeof result>) => run("undo", async () => void (await follow(api<MoveState>("queues/undo", { id: move.id }), to, true)));

  const sources = (found?.places ?? []).filter((p) => p.current).sort((a, b) => Number(b.playing) - Number(a.playing) || (b.changedAt ?? 0) - (a.changedAt ?? 0));
  const targets = (found?.places ?? []).filter((p) => p.receives);
  return (
    <div class="narrow">
      <p class="says">Pick up where you left off.</p>
      <p>
        <button onClick={look}>Look again</button>
      </p>
      <div role="status">
        {found?.waiting.map((server) => <p key={server} class="soft">Asking {serverName[server]}…</p>)}
        {result && (
          <p>
            <b>{result.undone ? `${result.to.name} has its earlier queue back.` : `Moved to ${result.to.name}.`}</b>{" "}
            {result.move.startsWith && `The track you were on is not there, so it starts with “${result.move.startsWith}”. `}
            {result.move.stillPlaying && "The old device could not be paused. "}
            {result.to.server === "navidrome" && "Open your Navidrome app and restore the saved queue. "}
            {result.move.canUndo && <button onClick={() => undo(result)}>Put the old queue back</button>}
          </p>
        )}
        {result && result.move.missing.length > 0 && (
          <details>
            <summary>{count(result.move.missing.length, "track is", "tracks are")} not in {serverName[result.to.server]}</summary>
            <ul class="plays">{result.move.missing.map((t, n) => <li key={n}><b>{t.title}</b> by {t.artist}</li>)}</ul>
          </details>
        )}
      </div>
      {error && <p class="error" role="alert">{error}</p>}
      {found?.problems.map((p) => <p key={p.server} class="error">{serverName[p.server]}: {p.error}</p>)}
      {found && !found.waiting.length && !sources.length && !error && <p>None of your devices has a queue right now. Play something, then look again.</p>}
      {sources.map((from) => {
        const others = targets.filter((to) => keyOf(to) !== keyOf(from));
        return (
          <section key={keyOf(from)}>
            <h2>{from.current!.title}</h2>
            <p>
              by {from.current!.artist}, at {clock(from.positionMs)}
              {from.whole && from.length > 1 && `, track ${from.index + 1} of ${from.length}`}
            </p>
            <p class="soft">
              {from.playing ? "Playing now on" : "On"} {from.name}{!from.playing && from.changedAt ? `, ${since(from.changedAt)}` : ""}.
              {!from.whole && " This app did not share the rest of its queue, so only this track can move."}
            </p>
            <div class="choices">
              {others.map((to) => (
                <button key={keyOf(to)} aria-disabled={moving !== ""} onClick={() => move(from, to)}>
                  {moving === `${keyOf(from)}>${keyOf(to)}` ? "Moving…" : `Continue on ${to.name}`}
                </button>
              ))}
            </div>
            {!others.length && found!.waiting.length === 0 && <p class="soft">No other device can take it. Open Jellyfin on the one you want to use, then look again.</p>}
          </section>
        );
      })}
    </div>
  );
}
