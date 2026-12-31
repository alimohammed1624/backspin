import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, type Me, setViewer, serverName, type ServerKind, type Setup, UNREACHABLE } from "./api.ts";
import { ContinueView } from "./continue.tsx";
import { Imports } from "./imports.tsx";
import { Login } from "./login.tsx";
import { count } from "./format.ts";
import { RewindView } from "./rewind.tsx";

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { dateStyle: "long" });

function History({ history }: { history: Me["history"] }) {
  if (history.first === null) {
    return (
      <section>
        <h2>Your history</h2>
        <p class="soft">Nothing here yet. Import past plays below, or wait for a server plugin to send new ones.</p>
      </section>
    );
  }
  return (
    <section>
      <h2>Your history</h2>
      <p>{count(history.listens, "listen", "listens")} since {day(history.first)}</p>
      {history.skips > 0 && <p class="soft">{count(history.skips, "skip", "skips")}, not counted as listens</p>}
      {history.estimated > 0 && (
        <p class="soft">{count(history.estimated, "listen has", "listens have")} an estimated length, because the server did not record it</p>
      )}
      {history.untimed > 0 && <p class="soft">{count(history.untimed, "listen has", "listens have")} an unknown length</p>}
      {history.uncertain > 0 && (
        <p class="soft">{count(history.uncertain, "track", "tracks")} could match more than one song, so kept separate</p>
      )}
    </section>
  );
}

function App() {
  const [setup, setSetup] = useState<Setup | null>(null);
  const [me, showMe] = useState<Me | null>(null);
  const [stale, setStale] = useState(false);
  // Someone else signed in from another tab. This one can no longer change anything.
  const [replaced, setReplaced] = useState(false);
  const setMe = (next: Me | null) => {
    setStale(false);
    setViewer(next);
    showMe(next);
  };
  // Answers can arrive late or out of order. One is shown only if nobody signed in or
  // out since it was asked for, and nothing asked for later has been shown already.
  const order = useRef({ asked: 0, shown: 0, page: 0 });
  const newPage = (next: Me | null) => {
    order.current.page++;
    setReplaced(false);
    setMe(next);
  };
  const ask = async (question: () => Promise<Me>): Promise<void> => {
    const [turn, page] = [++order.current.asked, order.current.page];
    const current = () => page === order.current.page && turn > order.current.shown;
    try {
      const answer = await question();
      if (!current()) return;
      order.current.shown = turn;
      if (me && answer.viewer !== me.viewer) setReplaced(true);
      else setMe(answer);
    } catch (e) {
      if (!current()) return;
      order.current.shown = turn;
      if (e instanceof ApiError && e.signedOut) newPage(null);
      throw e;
    }
  };
  const [error, setError] = useState("");
  const [view, setView] = useState<"rewind" | "continue" | "settings">("rewind");
  const heading = useRef<HTMLHeadingElement>(null);
  const people = me ? me.accounts.map((a) => a.server).join() : "signed out";
  const lastView = useRef("");

  // The control that had focus is gone after signing in, signing out or connecting.
  useEffect(() => {
    if (!setup) return;
    if (lastView.current && lastView.current !== people) heading.current?.focus();
    lastView.current = people;
  }, [setup, people]);

  const load = async () => {
    setError("");
    try {
      const [s, m] = await Promise.all([
        api<Setup>("setup"),
        api<Me>("me").catch((e) => {
          if (e instanceof ApiError && e.signedOut) return null;
          throw e;
        }),
      ]);
      setMe(m);
      setSetup(s);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => void load(), []);

  // New plays keep arriving while the page is open.
  const signedIn = me !== null;
  useEffect(() => {
    if (!signedIn) return;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      ask(() => api<Me>("me")).then(() => setError((shown) => (shown === UNREACHABLE ? "" : shown)), (e) => {
        if (e instanceof ApiError && e.signedOut) setError(e.message);
        else setStale(true);
      });
    };
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [signedIn, me?.viewer]);

  const act = async (work: () => Promise<Me>) => {
    setError("");
    try {
      await ask(work);
    } catch (e) {
      setError((e as Error).message);
      // Another browser may have changed the accounts.
      if (e instanceof ApiError && !e.signedOut) await ask(() => api<Me>("me")).catch(() => {});
    }
  };
  const signOut = async () => {
    setError("");
    try {
      await api("logout", {});
      newPage(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!setup) {
    return (
      <>
        <h1>backspin</h1>
        {error ? <><p class="error" role="alert">{error}</p><button onClick={load}>Try again</button></> : <p class="soft">Loading…</p>}
      </>
    );
  }
  if (!me) {
    return (
      <>
        <div class="bar"><h1 ref={heading} tabIndex={-1}>backspin</h1></div>
        {error && <p class="error" role="alert">{error}</p>}
        <div class="narrow"><Login setup={setup} servers={setup.servers} onDone={(m) => { setError(""); setView("rewind"); newPage(m); }} /></div>
      </>
    );
  }

  const connected = new Set(me.accounts.map((a) => a.server));
  const available = setup.servers.filter((s) => !connected.has(s));
  const disconnect = (server: ServerKind) => {
    if (confirm(`Disconnect ${serverName[server]}? Its plays become a separate history again.`)) {
      void act(() => api<Me>("unlink", { server }));
    }
  };
  return (
    <>
      <header class="bar">
        <h1 ref={heading} tabIndex={-1}>backspin</h1>
        <nav aria-label="Pages">
          <button class="plain" aria-current={view === "rewind" ? "page" : undefined} onClick={() => setView("rewind")}>Rewind</button>
          <button class="plain" aria-current={view === "continue" ? "page" : undefined} onClick={() => setView("continue")}>Continue here</button>
          <button class="plain" aria-current={view === "settings" ? "page" : undefined} onClick={() => setView("settings")}>Accounts and imports</button>
          <button class="plain" onClick={signOut}>Sign out</button>
        </nav>
      </header>
      {error && <p class="error" role="alert">{error}</p>}
      {replaced && (
        <p class="error" role="alert">
          Someone else has signed in with this browser. <button onClick={() => location.reload()}>Reload</button>
        </p>
      )}
      {stale && <p class="soft" role="status">backspin cannot be reached, so this may be out of date.</p>}
      {view === "rewind" && <RewindView me={me} onSettings={() => setView("settings")} onSignedOut={(e) => { newPage(null); setError(e.message); }} />}
      {view === "continue" && <ContinueView onSignedOut={(e) => { newPage(null); setError(e.message); }} />}
      {view === "settings" && <div class="narrow">
      <History history={me.history} />
      <section>
        <h2>Connected accounts</h2>
        {me.accounts.map((a) => (
          <div class="row" key={a.server}>
            <span>
              {serverName[a.server]}: {a.username ?? "unknown name"}
              {a.waiting && (
                <p class="soft">Waiting for the {serverName[a.server]} plugin to recognise you. It needs one song that you played to the end there, and then about a minute. If the plugin was set up again, sign out and back in.</p>
              )}
            </span>
            {!a.current && <button onClick={() => disconnect(a.server)}>Disconnect {serverName[a.server]}</button>}
          </div>
        ))}
      </section>
      <Imports jellyfin={setup.servers.includes("jellyfin") ? connected.has("jellyfin") : null} onDone={() => act(() => api<Me>("me"))} />
      {available.length > 0 && <Login key={available.join()} setup={setup} servers={available} link onDone={newPage} onSignedOut={(e) => { newPage(null); setError(e.message); }} />}
      </div>}
    </>
  );
}

render(<App />, document.getElementById("app")!);
