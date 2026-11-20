import { checkNames } from "./home-data";

/**
 * The names of the checks that run, in two slow rows. The list is the engine
 * catalogue (howitworks/modules-data.ts, labelled by lib/module-label.js),
 * never typed here. Pauses on hover; under prefers-reduced-motion the rows
 * stop and wrap (home.css) and the duplicate track is not shown.
 */
export function HomeMarquee() {
  const names = checkNames();
  const mid = Math.ceil(names.length / 2);
  const rows = [names.slice(0, mid), names.slice(mid)];
  return (
    <section className="hm-mq" aria-label="The checks GateTest runs">
      {rows.map((row, r) => (
        <div key={r} className={`hm-mq-row${r ? " hm-mq-rev" : ""}`}>
          <ul className="hm-mq-track">
            {row.map((n) => <li key={n}>{n}</li>)}
          </ul>
          <ul className="hm-mq-track" aria-hidden="true">
            {row.map((n) => <li key={n}>{n}</li>)}
          </ul>
        </div>
      ))}
    </section>
  );
}
