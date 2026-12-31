import { useEffect, useRef, useState } from "preact/hooks";
import type { Rewind } from "../src/rewind.ts";
import { addDays, count, showDay, showMonth, showRange } from "./format.ts";

const SIZE = 400;
const MIDDLE = SIZE / 2;
const OUTER = 176;
const INNER = 62;

const at = (radius: number, hour: number) => {
  const angle = (hour / 24) * 2 * Math.PI;
  return [MIDDLE + radius * Math.sin(angle), MIDDLE - radius * Math.cos(angle)] as const;
};
const clock = (hour: number) => `${String(hour).padStart(2, "0")}:00`;

function grooveName({ unit, grooves }: Rewind["record"], n: number, to: string): string {
  const { from } = grooves[n]!;
  if (unit === "day") return showDay(from);
  if (unit === "month") return showMonth(from);
  if (unit === "year") return from.slice(0, 4);
  const last = addDays(from, 6);
  return showRange(from, last < to ? last : to);
}

/**
 * The period pressed as a record. It plays from the edge inwards, one groove per
 * day, week, month or year. The angle is the hour of the day, midnight at the top.
 */
export function RecordChart({ rewind }: { rewind: Rewind }) {
  const { record, to, from } = rewind;
  const [hover, setHover] = useState<{ groove: number; hour: number; x: number; y: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const disc = useRef<SVGGElement>(null);
  const pitch = (OUTER - INNER) / record.grooves.length;
  const radius = (n: number) => OUTER - (n + 0.5) * pitch;
  const most = Math.max(1, ...record.grooves.flatMap((g) => g.hours));
  // With few different counts, each keeps a step of its own.
  const step = (n: number) => (most <= 5 ? n + 5 - most : Math.ceil((n / most) * 5));
  const thick = Math.min(9, pitch * 0.78);

  useEffect(() => {
    const element = disc.current!;
    element.classList.remove("spin");
    element.getBoundingClientRect(); // Restarts the animation.
    element.classList.add("spin");
    setHover(null);
  }, [from, to]);

  const arc = (n: number, hour: number) => {
    const gap = 1 / radius(n) / (2 * Math.PI / 24);
    const [x1, y1] = at(radius(n), hour + gap);
    const [x2, y2] = at(radius(n), hour + 1 - gap);
    return `M${x1.toFixed(2)} ${y1.toFixed(2)}A${radius(n).toFixed(2)} ${radius(n).toFixed(2)} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  };
  const hours = Array.from({ length: 24 }, (_, h) => record.grooves.reduce((sum, g) => sum + g.hours[h]!, 0));
  const busiest = hours.indexOf(Math.max(...hours));
  const show = (groove: number, hour: number) => {
    const rect = box.current!.querySelector("svg")!.getBoundingClientRect();
    const [x, y] = at(radius(groove), hour + 0.5).map((v) => (v / SIZE) * rect.width) as [number, number];
    setHover({ groove, hour, x: Math.min(Math.max(x, 90), rect.width - 90), y });
  };
  const last = record.grooves.length - 1;
  /** Up and down change the groove, left and right the hour. */
  const onKey = (event: KeyboardEvent) => {
    const { groove, hour } = hover ?? { groove: 0, hour: busiest };
    const moves: Record<string, [number, number]> = {
      ArrowUp: [Math.max(0, groove - 1), hour], ArrowDown: [Math.min(last, groove + 1), hour],
      ArrowLeft: [groove, (hour + 23) % 24], ArrowRight: [groove, (hour + 1) % 24], Home: [0, hour], End: [last, hour],
    };
    if (event.key === "Escape") setHover(null);
    const next = moves[event.key];
    if (!next) return;
    event.preventDefault();
    if (hover) show(...next);
    else show(groove, hour);
  };
  const point = (event: PointerEvent) => {
    const rect = box.current!.querySelector("svg")!.getBoundingClientRect();
    const [x, y] = [event.clientX - rect.left, event.clientY - rect.top];
    const [dx, dy] = [(x / rect.width) * SIZE - MIDDLE, (y / rect.height) * SIZE - MIDDLE];
    const groove = Math.floor((OUTER - Math.hypot(dx, dy)) / pitch);
    if (groove < 0 || groove >= record.grooves.length) return setHover(null);
    const hour = Math.floor(((Math.atan2(dx, -dy) / (2 * Math.PI)) * 24 + 24) % 24);
    setHover({ groove, hour, x: Math.min(Math.max(x, 90), rect.width - 90), y });
  };

  const listens = hover ? record.grooves[hover.groove]!.hours[hover.hour]! : 0;
  return (
    <div>
      <div class="record" ref={box}>
        <svg
          viewBox={`0 0 ${SIZE} ${SIZE}`} role="img" onPointerMove={point} onPointerDown={point} onPointerLeave={(e: PointerEvent) => e.pointerType === "mouse" && setHover(null)}
          tabIndex={0} onKeyDown={onKey} onBlur={() => setHover(null)}
          aria-label={`Listening by hour of the day, one groove per ${record.unit}. Busiest around ${clock(busiest)}. Use the arrow keys to go through it. The tables below have the totals.`}
        >
          <g class="disc" ref={disc}>
            <circle cx={MIDDLE} cy={MIDDLE} r={OUTER + 7} fill="var(--vinyl)" />
            {record.grooves.map((_, n) => <circle key={n} cx={MIDDLE} cy={MIDDLE} r={radius(n)} fill="none" stroke="var(--groove)" stroke-width={Math.min(1, pitch * 0.3)} />)}
            {record.grooves.map((g, n) => g.hours.map((listens, hour) => listens > 0 && (
              <path key={`${n}-${hour}`} d={arc(n, hour)} fill="none" stroke={`var(--play-${step(listens)})`} stroke-width={thick} />
            )))}
            {hover && <path d={arc(hover.groove, hover.hour)} fill="none" stroke="#fff" stroke-width={Math.max(thick, 3)} />}
            <circle cx={MIDDLE} cy={MIDDLE} r={INNER - 8} fill="var(--label)" />
            <circle cx={MIDDLE} cy={MIDDLE} r={4} fill="var(--page)" />
            <text class="label-text" x={MIDDLE} y={MIDDLE - 15} style={{ fontSize: "19px" }}>{rewind.totals.listens.toLocaleString()}</text>
            <text class="label-text" x={MIDDLE} y={MIDDLE + 24} style={{ fontSize: "12px" }}>{rewind.totals.listens === 1 ? "listen" : "listens"}</text>
          </g>
          <text x={MIDDLE} y={12} text-anchor="middle">midnight</text>
          <text x={SIZE - 2} y={MIDDLE + 4} text-anchor="end">6</text>
          <text x={MIDDLE} y={SIZE - 4} text-anchor="middle">noon</text>
          <text x={2} y={MIDDLE + 4}>18</text>
        </svg>
        {hover && (
          <div class="tip" role="status" style={{ left: `${hover.x}px`, top: `${hover.y}px` }}>
            <strong>{listens ? count(listens, "listen", "listens") : "Nothing"}</strong>
            {grooveName(record, hover.groove, to)}, {clock(hover.hour)} to {clock((hover.hour + 1) % 24)}
          </div>
        )}
      </div>
      <div class="key">
        <span>1</span>
        {[1, 2, 3, 4, 5].filter((n) => most >= 5 || n > 5 - most).map((n) => <i key={n} style={{ background: `var(--play-${n})` }} />)}
        <span>{most > 1 ? `${most} listens in an hour` : "listen in an hour"}</span>
      </div>
      <details>
        <summary>How to read this, and the numbers</summary>
        <p class="soft">
          The record plays from the edge inwards. Each groove is one {record.unit}, and the angle is the hour of the day. Brighter means more listens.
        </p>
        <div class="scroll" tabIndex={0} role="region" aria-label="Listens by time">
          <table>
            <thead><tr><th>Hour</th><th>Listens</th></tr></thead>
            <tbody>{hours.map((n, h) => <tr key={h}><td>{clock(h)}</td><td>{n.toLocaleString()}</td></tr>)}</tbody>
          </table>
          <table>
            <thead><tr><th>{record.unit[0]!.toUpperCase() + record.unit.slice(1)}</th><th>Listens</th></tr></thead>
            <tbody>
              {record.grooves.map((g, n) => (
                <tr key={g.from}><td>{grooveName(record, n, to)}</td><td>{g.hours.reduce((a, b) => a + b).toLocaleString()}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
