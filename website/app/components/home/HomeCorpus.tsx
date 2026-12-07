import Link from "next/link";
import precision from "../../data/precision.json";
import { Faq } from "../v2/Faq";
import { CORPUS_SIZE } from "./home-data";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { freshness, MAX_AGE_DAYS } = require("../../lib/data-freshness") as {
  freshness: (g: string, max: number, o?: { engineVersion?: string }) => { label: string; current: boolean };
  MAX_AGE_DAYS: { precision: number };
};

/**
 * Precision and the questions, kept from the previous home page and restyled
 * to the glossy finish. The corpus was a bar chart; DESIGN.md retires block
 * charts (Craig rejected them), so it is now ruled rows on one glass plate:
 * a count is a figure. Every row is a pinned third-party repository from
 * data/precision.json, the file /precision renders. The date and engine shown
 * come from that file, never from a cadence typed here (lib/data-freshness.js). A ceiling only ratchets down; NodeGoat has a recall floor
 * instead (it must keep finding at least that many).
 */
interface Repo { name: string; why: string; blocking: number; ceiling?: number | null; floor?: number | null; ok: boolean }

export function HomeCorpus() {
  const repos = precision.repos as Repo[];
  const withCeiling = repos.filter((r) => typeof r.ceiling === "number");
  const clean = repos.filter((r) => r.blocking === 0).length;
  const fresh = freshness(precision.generatedAt, MAX_AGE_DAYS.precision, { engineVersion: precision.engineVersion });
  return (
    <section id="precision" className="hm-section hm-corpus" aria-labelledby="hm-corpus-h">
      <div className="hm-in">
        <h2 id="hm-corpus-h" className="hm-h2">A gate that blocks clean code gets uninstalled. So the numbers are public.</h2>
        <p className="hm-lede">
          Measured on {CORPUS_SIZE} pinned commits of repositories we do not control. Each has a
          ceiling on blocking findings that only goes down. {clean} of them have none today. This is the corpus the rules are tuned against, not unseen code.
        </p>
        <div className="hm-plate hm-corpus-plate">
          <ul className="hm-rows" aria-label="Blocking findings against the ceiling, per repository">
            {withCeiling.map((r) => (
              <li key={r.name} title={r.why}>
                <i className={r.ok ? "hm-orb" : "hm-found-mark"} aria-hidden="true" />
                <span className="hm-rname">{r.name}</span>
                <span className="hm-rfig">{r.blocking} of {r.ceiling} allowed</span>
              </li>
            ))}
            {repos.filter((r) => typeof r.floor === "number").map((r) => (
              <li key={r.name} title={r.why}>
                <i className="hm-orb" aria-hidden="true" />
                <span className="hm-rname">{r.name}</span>
                <span className="hm-rfig">{r.blocking} found, must find {r.floor}</span>
              </li>
            ))}
          </ul>
          <p className="hm-note">
            {fresh.label}.{" "}
            <Link href="/precision">Every repository, every commit, every ceiling</Link>
          </p>
        </div>
        <div className="hm-faq">
          <h2 className="hm-h2">The questions engineers ask first</h2>
          <div className="hm-plate hm-faq-plate"><Faq /></div>
        </div>
      </div>
    </section>
  );
}
