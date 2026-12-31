import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, type Me, serverName, type ServerKind, type Setup } from "./api.ts";

interface Props {
  setup: Setup;
  servers: ServerKind[];
  link?: boolean;
  onDone: (me: Me) => void;
  onSignedOut?: (error: Error) => void;
}

/** Signs in, or connects another account when `link` is set. */
export function Login({ setup, servers, link = false, onDone, onSignedOut }: Props) {
  const [server, setServer] = useState(servers[0]!);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [quick, setQuick] = useState<{ id: string; code: string } | null>(null);

  const codeBox = useRef<HTMLDivElement>(null);
  const firstField = useRef<HTMLInputElement>(null);
  useEffect(() => codeBox.current?.focus(), [quick]);
  const usePassword = () => {
    setQuick(null);
    // Once the form is back on the page.
    setTimeout(() => firstField.current?.focus());
  };

  const fail = (e: unknown) => {
    if (e instanceof ApiError && e.signedOut && onSignedOut) onSignedOut(e);
    else setError((e as Error).message);
  };

  useEffect(() => {
    if (!quick) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const result = await api<Me | { waiting: true }>("quick-connect/finish", { id: quick.id, link });
        if (stopped) return;
        if ("waiting" in result) timer = setTimeout(check, 2000);
        else onDone(result);
      } catch (e) {
        if (stopped) return;
        // A dropped connection is common while switching apps on a phone. The code is still good.
        if (e instanceof ApiError && !e.reached) {
          timer = setTimeout(check, 3000);
          return;
        }
        setQuick(null);
        fail(e);
      }
    };
    timer = setTimeout(check, 2000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [quick]);

  // The form can go away while a request is running, for example after signing out.
  const open = useRef(true);
  useEffect(() => () => void (open.current = false), []);
  const done = (me: Me) => {
    if (open.current) onDone(me);
  };

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: Event) => {
    event.preventDefault();
    // Not disabled, because a disabled button loses the keyboard focus.
    if (busy) return;
    void run(async () => done(await api<Me>(link ? "link" : "login", { server, username, password })));
  };

  return (
    <section>
      <h2>{link ? `Connect ${serverName[server]}` : "Sign in"}</h2>
      {servers.length > 1 && (
        <div class="choices" role="group" aria-label="Server">
          {servers.map((s) => (
            <button type="button" key={s} disabled={busy} aria-pressed={s === server} onClick={() => { setServer(s); setQuick(null); setError(""); }}>
              {serverName[s]}
            </button>
          ))}
        </div>
      )}
      {quick ? (
        <div ref={codeBox} tabIndex={-1} role="status">
          <p class="soft">In Jellyfin, open Quick Connect from your user menu and enter:</p>
          <p class="code">{quick.code}</p>
          <button type="button" onClick={usePassword}>Use a password instead</button>
        </div>
      ) : (
        <form onSubmit={submit}>
          <label>
            {serverName[server]} username
            <input ref={firstField} value={username} onInput={(e) => setUsername(e.currentTarget.value)} autocomplete="username" autocapitalize="none" required />
          </label>
          <label>
            Password
            <input type="password" value={password} onInput={(e) => setPassword(e.currentTarget.value)} autocomplete="current-password" />
          </label>
          <button class="main" aria-disabled={busy}>{busy ? "Checking…" : link ? "Connect" : "Sign in"}</button>
          {server === "jellyfin" && setup.quickConnect && (
            <button type="button" disabled={busy} onClick={() => run(async () => setQuick(await api("quick-connect", {})))}>
              Use Quick Connect
            </button>
          )}
        </form>
      )}
      {error && <p class="error" role="alert">{error}</p>}
    </section>
  );
}
