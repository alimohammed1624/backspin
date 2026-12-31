import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, type Me, setViewer, serverName, type ServerKind, type Setup } from "./api.ts";
import { Login } from "./login.tsx";

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { dateStyle: "long" });
const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function History({ history }: { history: Me["history"] }) {
  if (history.first === null) {
    return (
      <section>
        <h2>Your history</h2>
        <p class="soft">Nothing here yet. Plays appear once a server plugin is sending them.</p>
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
  // Counts what was shown, so an answer to an older question is not shown over it.
  const shown = useRef(0);
  const [stale, setStale] = useState(false);
  const setMe = (next: Me | null) => {
    shown.current++;
    setStale(false);
    setViewer(next);
    showMe(next);
  };
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const view = me ? me.accounts.map((a) => a.server).join() : "signed out";
  const lastView = useRef("");

  // The control that had focus is gone after signing in, signing out or connecting.
  useEffect(() => {
    if (!setup) return;
    if (lastView.current && lastView.current !== view) heading.current?.focus();
    lastView.current = view;
  }, [setup, view]);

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
      const asked = shown.current;
      api<Me>("me").then(
        (m) => {
          // Leave the page alone if someone else has signed in. Its next action will say so.
          if (asked === shown.current && m.viewer === me.viewer) setMe(m);
        },
        (e) => {
          if (asked !== shown.current) return;
          if (e instanceof ApiError && e.signedOut) {
            setMe(null);
            setError(e.message);
          } else setStale(true);
        },
      );
    };
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [signedIn, me?.viewer]);

  const act = async (work: () => Promise<Me | null>) => {
    setError("");
    try {
      setMe(await work());
    } catch (e) {
      if (e instanceof ApiError && e.signedOut) setMe(null);
      setError((e as Error).message);
      // Another browser may have changed the accounts.
      if (e instanceof ApiError && !e.signedOut) await api<Me>("me").then((m) => m.viewer === me?.viewer && setMe(m), () => {});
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
        <h1 ref={heading} tabIndex={-1}>backspin</h1>
        {error && <p class="error" role="alert">{error}</p>}
        <Login setup={setup} servers={setup.servers} onDone={(m) => { setError(""); setMe(m); }} />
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
      <header>
        <h1 ref={heading} tabIndex={-1}>backspin</h1>
        <button onClick={() => act(async () => { await api("logout", {}); return null; })}>Sign out</button>
      </header>
      {error && <p class="error" role="alert">{error}</p>}
      {stale && <p class="soft" role="status">backspin cannot be reached, so this may be out of date.</p>}
      <History history={me.history} />
      <section>
        <h2>Connected accounts</h2>
        {me.accounts.map((a) => (
          <div class="row" key={a.server}>
            <span>
              {serverName[a.server]}: {a.username ?? "unknown name"}
              {a.waiting && (
                <p class="soft">Waiting for the {serverName[a.server]} plugin. This can take a minute. If its plugin was set up again, sign out and back in.</p>
              )}
            </span>
            {!a.current && <button onClick={() => disconnect(a.server)}>Disconnect {serverName[a.server]}</button>}
          </div>
        ))}
      </section>
      {available.length > 0 && <Login key={available.join()} setup={setup} servers={available} link onDone={setMe} onSignedOut={(e) => { setMe(null); setError(e.message); }} />}
    </>
  );
}

render(<App />, document.getElementById("app")!);
