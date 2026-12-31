import { useEffect, useRef, useState } from "preact/hooks";
import { api, currentViewer, type ImportReport } from "./api.ts";

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

const SKIPPED: Record<string, (n: number) => string> = {
  podcasts: (n) => `${plural(n, "podcast play", "podcast plays")} left out`,
  audiobooks: (n) => `${plural(n, "audiobook play", "audiobook plays")} left out`,
  videos: (n) => `${plural(n, "video play", "video plays")} left out`,
  removedTracks: (n) => `${plural(n, "play", "plays")} left out because Spotify no longer names the track`,
  otherPeople: (n) => `${plural(n, "play", "plays")} by other people left out`,
  notMusic: (n) => `${plural(n, "film, episode or other play", "film, episode and other plays")} left out`,
};

function combine(reports: ImportReport[]): ImportReport {
  const total: ImportReport = { added: 0, known: 0, moved: 0, skipped: {}, unreadable: 0, adjustedTimes: 0, maybeIncomplete: reports.some((r) => r.maybeIncomplete) };
  for (const r of reports) {
    for (const key of ["added", "known", "moved", "unreadable", "adjustedTimes"] as const) total[key] += r[key];
    for (const [reason, n] of Object.entries(r.skipped)) total.skipped[reason] = (total.skipped[reason] ?? 0) + n;
  }
  return total;
}

function Result({ report }: { report: ImportReport }) {
  return (
    <div role="status">
      <p><strong>{plural(report.added, "play", "plays")} added</strong></p>
      <ul class="soft notes">
        {report.moved > 0 && <li>{plural(report.moved, "play was", "plays were")} already here and moved to the right time</li>}
        {report.known > 0 && <li>{plural(report.known, "play was", "plays were")} already here</li>}
        {Object.entries(report.skipped).map(([reason, n]) => <li key={reason}>{SKIPPED[reason]?.(n) ?? `${n} left out`}</li>)}
        {report.unreadable > 0 && <li>{plural(report.unreadable, "row", "rows")} could not be read</li>}
        {report.maybeIncomplete && <li>The newest plays may be missing. Stop Jellyfin for a moment, copy the file again and import it once more</li>}
        {report.adjustedTimes > 0 && (
          <li>{plural(report.adjustedTimes, "play", "plays")} during a clock change may be an hour off</li>
        )}
      </ul>
    </div>
  );
}

interface UploadProps {
  label: string;
  accept: string;
  multiple?: boolean;
  path: (fileName: string) => string;
  onDone: () => void;
}

function Upload({ label, accept, multiple = false, path, onDone }: UploadProps) {
  const [busy, setBusy] = useState("");
  const [report, setReport] = useState<ImportReport | null>(null);
  const [error, setError] = useState("");
  // False once the page is gone, for example after signing out.
  const open = useRef(true);
  useEffect(() => () => void (open.current = false), []);

  const start = async (event: { currentTarget: HTMLInputElement }) => {
    const input = event.currentTarget;
    const files = [...(input.files ?? [])];
    if (!files.length) return;
    setReport(null);
    setError("");
    const reports: ImportReport[] = [];
    const viewer = currentViewer();
    try {
      for (const [i, file] of files.entries()) {
        if (!open.current) return;
        setBusy(files.length > 1 ? `Importing file ${i + 1} of ${files.length}…` : "Importing…");
        try {
          reports.push(await api<ImportReport>(path(file.name), file, viewer));
        } catch (e) {
          throw new Error(`${file.name}: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      input.value = "";
      setBusy("");
      if (reports.length) {
        setReport(combine(reports));
        onDone();
      }
    }
  };

  return (
    <>
      <label>
        {label}
        <input type="file" accept={accept} multiple={multiple} disabled={busy !== ""} onChange={start} />
      </label>
      {busy && <p class="soft" role="status">{busy}</p>}
      {report && <Result report={report} />}
      {error && <p class="error" role="alert">{error}</p>}
    </>
  );
}

const ownZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zones = [...new Set(["UTC", ownZone, ...Intl.supportedValuesOf("timeZone")])].sort();

/** `jellyfin` is null when this backspin has no Jellyfin server at all. */
export function Imports({ jellyfin, onDone }: { jellyfin: boolean | null; onDone: () => void }) {
  const [zone, setZone] = useState(ownZone);
  return (
    <section>
      <h2>Import past plays</h2>
      <p class="soft">Importing the same file twice is safe.</p>
      <h3>Spotify</h3>
      <p class="soft">
        Ask Spotify for your Extended streaming history, then choose the ZIP it sends you. Your location and IP address are not kept.
      </p>
      <Upload label="Spotify ZIP or JSON files" accept=".zip,.json" multiple path={(name) => `import/spotify?${new URLSearchParams({ name })}`} onDone={onDone} />
      {jellyfin !== null && <h3>Jellyfin Playback Reporting</h3>}
      {jellyfin === null ? null : jellyfin ? (
        <>
          <p class="soft">Choose playback_reporting.db from Jellyfin's data folder. Only your own music plays are imported.</p>
          <label>
            Timezone of the Jellyfin server
            <select value={zone} onChange={(e) => setZone(e.currentTarget.value)}>
              {zones.map((z) => <option key={z}>{z}</option>)}
            </select>
          </label>
          <p class="soft">
            In Docker this is UTC, unless you set another one with TZ. If the hours turn out wrong, import the file again with another timezone.
          </p>
          <Upload label="playback_reporting.db" accept=".db" path={() => `import/playback-reporting?timezone=${encodeURIComponent(zone)}`} onDone={onDone} />
        </>
      ) : (
        <p class="soft">Connect your Jellyfin account first.</p>
      )}
    </section>
  );
}
