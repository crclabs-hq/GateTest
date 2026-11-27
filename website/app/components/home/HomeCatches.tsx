import Link from "next/link";
import { getModulesByCategory } from "../howitworks/module-slugs";
import { moduleLabel } from "../../lib/module-label";
import { CHECKS } from "./home-data";

/**
 * "What it catches": one plate per engine category, with its real check
 * count and three of its real check names. Everything is read from the engine
 * catalogue (howitworks/modules-data.ts, labelled by lib/module-label.js);
 * a category that is not available yet (the live attack probes) is not shown.
 */
const SAMPLE = 3;

export function HomeCatches() {
  const cats = getModulesByCategory().filter((c) => !c.comingSoon);
  return (
    <section id="catches" className="hm-section hm-catch" aria-labelledby="hm-catch-h">
      <div className="hm-in">
        <h2 id="hm-catch-h" className="hm-h2">What it catches.</h2>
        <p className="hm-lede">
          {CHECKS} checks in {cats.length} groups, from a missing semicolon to a poisoned dependency. Each one
          names the line.
        </p>
        <ul className="hm-catch-grid">
          {cats.map((c) => (
            <li key={c.id} className="hm-plate hm-catch-card">
              <h3>{c.title}</h3>
              <p>{c.blurb}</p>
              <ul aria-label={`Some ${c.title} checks`}>
                {c.modules.slice(0, SAMPLE).map((m) => <li key={m.name}>{moduleLabel(m.name)}</li>)}
              </ul>
              <b>{c.modules.length} checks</b>
            </li>
          ))}
        </ul>
        <Link className="btn-secondary hm-btn hm-catch-all" href="/modules">Browse every check</Link>
      </div>
    </section>
  );
}
