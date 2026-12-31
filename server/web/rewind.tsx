import { useEffect, useRef, useState } from "preact/hooks";
import type { Change, Ranked, Rewind } from "../src/rewind.ts";
import { api, ApiError, type Me, serverName, type ServerKind } from "./api.ts";
import { addDays, count, localDay, showDay, showLength, showRange, showShortDay, zone } from "./format.ts";
import type { PlaylistState } from "../src/playlists.ts";
import { RecordChart } from "./record.tsx";

interface Dates {
  from: string;
  to: string;
}

function shortcuts(me: Me): (Dates & { name: string })[] {
  const today = localDay();
  const year = Number(today.slice(0, 4));
  const list = [
    { name: "Last 7 days", from: addDays(today, -6), to: today },
    { name: "Last 30 days", from: addDays(today, -29), to: today },
    { name: "This year", from: `${year}-01-01`, to: today },
    { name: "Last year", from: `${year - 1}-01-01`, to: `${year - 1}-12-31` },
  ];
  if (me.history.first !== null) list.push({ name: "All time", from: localDay(me.history.first), to: today });
  return list;
}

function fromAddress(): Dates | null {
  const query = new URLSearchParams(location.search);
  const [from, to] = [query.get("from") ?? "", query.get("to") ?? ""];
  return /^\d{4}-\d\d-\d\d$/.test(from) && /^\d{4}-\d\d-\d\d$/.test(to) && from <= to ? { from, to } : null;
}

function PeriodPicker({ me, dates, onPick }: { me: Me; dates: Dates; onPick: (dates: Dates) => void }) {
  const [draft, setDraft] = useState(dates);
  useEffect(() => setDraft(dates), [dates]);
  const change = (part: Partial<Dates>) => {
    const next = { ...draft, ...part };
    setDraft(next);
    // Half-typed dates are empty until they are complete.
    if (next.from && next.to && next.from <= next.to && next.from > "1999") onPick(next);
  };
  const backwards = draft.from !== "" && draft.to !== "" && draft.from > draft.to;
  return (
    <div class="period">
      <div class="choices" role="group" aria-label="Period">
        {shortcuts(me).map((s) => (
          <button key={s.name} aria-pressed={s.from === dates.from && s.to === dates.to} onClick={() => onPick({ from: s.from, to: s.to })}>{s.name}</button>
        ))}
      </div>
      <div class="dates">
        <label>From<input type="date" value={draft.from} onChange={(e) => change({ from: e.currentTarget.value })} /></label>
        <label>To<input type="date" value={draft.to} onChange={(e) => change({ to: e.currentTarget.value })} /></label>
      </div>
      {backwards && <p class="error" role="alert">The first day comes after the last.</p>}
    </div>
  );
}

function RankedList({ title, items }: { title: string; items: Ranked[] }) {
  if (!items.length) return null;
  const most = items[0]!.listens;
  return (
    <section>
      <h2>{title}</h2>
      <ol class="ranked">
        {items.map((item, n) => (
          <li key={`${item.name}/${item.by}`}>
            <span class="rank">{n + 1}</span>
            <span class="name">{item.name}{item.by && <small>{item.by}</small>}</span>
            <span class="count" title={showLength(item.playedMs)}>{item.listens.toLocaleString()}</span>
            <span class="length" style={{ width: `${(item.listens / most) * 100}%` }} />
          </li>
        ))}
      </ol>
    </section>
  );
}

const change = (c: Change) =>
  c.before === 0 ? `${count(c.now, "listen", "listens")}, none before` : c.now === 0 ? `none, ${count(c.before, "listen", "listens")} before` : `${c.now.toLocaleString()} listens, ${c.before.toLocaleString()} before`;

function Stories({ rewind }: { rewind: Rewind }) {
  const { previous, discoveries, comebacks, obsessions, eras, busiestDay } = rewind;
  const spanDays = (from: string, to: string) => Math.max(10, (Date.parse(to) - Date.parse(from)) / 86_400_000);
  if (!previous && !discoveries && !comebacks && !obsessions && !eras && !busiestDay) return null;
  return (
    <div class="stories">
      {eras && (
        <section class="wide">
          <h2>Months that belonged to someone</h2>
          <ol class="eras">
            {eras.map((e) => (
              <li key={e.from} style={{ "--days": spanDays(e.from, e.to) }}>
                <b>{e.name}</b>
                <div class="soft">{showRange(e.from, e.to)}</div>
                <div class="soft">{Math.round(e.share * 100)}% of your listens</div>
              </li>
            ))}
          </ol>
        </section>
      )}
      {obsessions && (
        <section>
          <h2>On repeat</h2>
          <ul class="plays">
            {obsessions.map((o) => (
              <li key={o.name + o.from}><b>{o.name}</b> by {o.by}<small>{count(o.listens, "time", "times")} {o.from === o.to ? `on ${showDay(o.from)}` : `in ${showRange(o.from, o.to)}`}</small></li>
            ))}
          </ul>
        </section>
      )}
      {discoveries && (
        <section>
          <h2>{discoveries.artists ? `${count(discoveries.artists, "artist", "artists")} you had never played` : `${count(discoveries.tracks, "track", "tracks")} you had never played`}</h2>
          {discoveries.artists > 0 && <p class="soft">{count(discoveries.tracks, "new track", "new tracks")} in all.</p>}
          <ul class="plays">
            {discoveries.favourites.map((f) => <li key={f.name}><b>{f.name}</b><small>first on {showShortDay(f.on)}, {count(f.listens, "listen", "listens")} since</small></li>)}
          </ul>
        </section>
      )}
      {comebacks && (
        <section>
          <h2>Back after a long time</h2>
          <ul class="plays">
            {comebacks.map((c) => <li key={c.name}><b>{c.name}</b><small>{count(c.awayDays, "day", "days")} away, back on {showShortDay(c.on)} with {count(c.listens, "listen", "listens")}</small></li>)}
          </ul>
        </section>
      )}
      {previous && previous.risers.length + previous.fallers.length > 0 && (
        <section>
          <h2>Compared with {showRange(previous.from, previous.to)}</h2>
          {previous.risers.length > 0 && <><h3>More of</h3><ul class="plays">{previous.risers.map((c) => <li key={c.name}><b>{c.name}</b><small>{change(c)}</small></li>)}</ul></>}
          {previous.fallers.length > 0 && <><h3>Less of</h3><ul class="plays">{previous.fallers.map((c) => <li key={c.name}><b>{c.name}</b><small>{change(c)}</small></li>)}</ul></>}
        </section>
      )}
      {busiestDay && (
        <section>
          <h2>Your busiest day</h2>
          <p>{showDay(busiestDay.on)}, with {count(busiestDay.listens, "listen", "listens")} and {showLength(busiestDay.playedMs)} of music.</p>
        </section>
      )}
    </div>
  );
}

function SavePlaylist({ me, rewind, changing }: { me: Me; rewind: Rewind; changing: boolean }) {
  const { from, to } = rewind;
  const suggested = `Rewind ${showRange(from, to)}`;
  const [name, setName] = useState(suggested);
  const [server, setServer] = useState<ServerKind>(me.accounts[0]!.server);
  const [playlist, setPlaylist] = useState<PlaylistState | null>(null);
  const [error, setError] = useState("");
  const turn = useRef(0);
  useEffect(() => {
    // Another period is another playlist.
    turn.current++;
    setName(suggested);
    setPlaylist(null);
    setError("");
    return () => void turn.current++;
  }, [from, to]);

  const busy = playlist !== null && (playlist.state === "looking" || playlist.state === "saving");
  const save = async (event: Event) => {
    event.preventDefault();
    // While other dates load, this would still save the ones before.
    if (busy || changing) return;
    const mine = ++turn.current;
    setError("");
    try {
      let state = await api<PlaylistState>("playlist", { server, name, from, to, timezone: zone });
      while (mine === turn.current) {
        setPlaylist(state);
        if (state.state === "done" || state.state === "failed") break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        state = await api<PlaylistState>(`playlist?id=${state.id}`);
      }
    } catch (e) {
      if (mine !== turn.current) return;
      setPlaylist(null);
      setError((e as Error).message);
    }
  };
  return (
    <section>
      <h2>Take it with you</h2>
      <p>Save the most played tracks of this period as a private playlist.</p>
      <form onSubmit={save}>
        {me.accounts.length > 1 && (
          <div class="choices" role="group" aria-label="Save to">
            {me.accounts.map((a) => (
              <button type="button" key={a.server} disabled={busy} aria-pressed={a.server === server} onClick={() => { setServer(a.server); setPlaylist(null); setError(""); }}>
                {serverName[a.server]}
              </button>
            ))}
          </div>
        )}
        <label>Playlist name<input value={name} maxLength={100} required onInput={(e) => setName(e.currentTarget.value)} /></label>
        <button class="main" aria-disabled={busy || changing}>{busy ? "Saving…" : `Save to ${serverName[server]}`}</button>
      </form>
      <div role="status">
        {playlist?.state === "done" && (
          <p>
            Saved {count(playlist.saved, "track", "tracks")} to “{playlist.name}”. Saving this period again updates it.
          </p>
        )}
        {playlist && playlist.missing.length > 0 && !busy && (
          <details>
            <summary>{count(playlist.missing.length, "track is", "tracks are")} not in {serverName[server]}</summary>
            <ul class="plays">{playlist.missing.map((t) => <li key={t.title + t.artist}><b>{t.title}</b> by {t.artist}</li>)}</ul>
          </details>
        )}
      </div>
      {(error || playlist?.state === "failed") && <p class="error" role="alert">{error || playlist?.error}</p>}
    </section>
  );
}

function Opening({ rewind }: { rewind: Rewind }) {
  const { totals, previous, knownSince } = rewind;
  const percent = previous && Math.round((totals.listens / previous.listens - 1) * 100);
  return (
    <div>
      <p class="says">
        You played {count(totals.tracks, "track", "different tracks")}
        {totals.artists > 0 && ` by ${count(totals.artists, "artist", "artists")}`}
        {totals.playedMs > 0 && `, for ${showLength(totals.playedMs)}`}.
      </p>
      <p>{showRange(rewind.from, rewind.to)}</p>
      {previous && percent !== undefined && (
        <p>{percent === 0 ? "As many listens as" : `${Math.abs(percent).toLocaleString()}% ${percent! > 0 ? "more" : "fewer"} listens than`} in the {count(rewind.days, "day", "days")} before.</p>
      )}
      {totals.skips > 0 && <p class="soft">{count(totals.skips, "skip", "skips")} left out.</p>}
      {totals.estimated > 0 && <p class="soft">The time is partly estimated: {count(totals.estimated, "listen", "listens")} came without a length.</p>}
      {totals.untimed > 0 && <p class="soft">{count(totals.untimed, "listen has", "listens have")} no known length, so the time leaves {totals.untimed === 1 ? "it" : "them"} out.</p>}
      {knownSince && knownSince > rewind.from && <p class="soft">Your known history begins on {showDay(knownSince)}.</p>}
    </div>
  );
}

export function RewindView({ me, onSignedOut, onSettings }: { me: Me; onSignedOut: (error: Error) => void; onSettings: () => void }) {
  const [dates, setDates] = useState<Dates>(() => fromAddress() ?? shortcuts(me).find((s) => s.name === "This year")!);
  const [rewind, setRewind] = useState<Rewind | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const turn = useRef(0);

  const load = async (fresh: boolean) => {
    const mine = ++turn.current;
    if (fresh) setLoading(true);
    try {
      const result = await api<Rewind>(`rewind?${new URLSearchParams({ from: dates.from, to: dates.to, timezone: zone })}`);
      if (mine !== turn.current) return;
      setRewind(result);
      setError("");
    } catch (e) {
      if (mine !== turn.current) return;
      if (e instanceof ApiError && e.signedOut) onSignedOut(e);
      else if (fresh) setError((e as Error).message);
    }
    if (mine === turn.current) setLoading(false);
  };
  useEffect(() => {
    history.replaceState(null, "", `?${new URLSearchParams({ from: dates.from, to: dates.to })}`);
    void load(true);
  }, [dates]);
  // Also when new plays have arrived, without dimming the page.
  const seen = useRef(me);
  useEffect(() => {
    if (JSON.stringify(seen.current) !== JSON.stringify(me)) void load(false);
    seen.current = me;
  }, [me]);
  useEffect(() => () => void turn.current++, []);

  if (me.history.first === null) {
    return (
      <div class="narrow">
        <p class="says">Nothing to rewind yet.</p>
        <p>Bring in past plays from Spotify or Jellyfin, or wait for a server plugin to send new ones.</p>
        <button class="main" onClick={onSettings}>Import past plays</button>
      </div>
    );
  }
  return (
    <>
      <PeriodPicker me={me} dates={dates} onPick={setDates} />
      {error && <p class="error" role="alert">{error} <button onClick={() => load(true)}>Try again</button></p>}
      <div aria-busy={loading} class={loading && rewind ? "loading" : ""}>
        {!rewind && loading && <p class="soft">Loading…</p>}
        {rewind && rewind.totals.listens === 0 && (
          <div class="narrow">
            <p class="says">No listens in {showRange(rewind.from, rewind.to)}.</p>
            {rewind.totals.skips > 0 && <p>Only {count(rewind.totals.skips, "skip", "skips")}, which are not counted.</p>}
            {rewind.knownSince && <p>Your known history begins on {showDay(rewind.knownSince)}.</p>}
          </div>
        )}
        {rewind && rewind.totals.listens > 0 && (
          <>
            <div class="opening">
              <RecordChart key={`${rewind.from}/${rewind.to}`} rewind={rewind} />
              <Opening rewind={rewind} />
            </div>
            <div class="lists">
              <RankedList title="Artists" items={rewind.top.artists} />
              <RankedList title="Tracks" items={rewind.top.tracks} />
              <RankedList title="Albums" items={rewind.top.albums} />
            </div>
            <Stories rewind={rewind} />
            <div class="stories"><SavePlaylist me={me} rewind={rewind} changing={loading} /></div>
          </>
        )}
      </div>
    </>
  );
}
