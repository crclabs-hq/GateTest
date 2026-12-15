import precision from "../../data/precision.json";
import { CHECKS, CORPUS_SIZE, SCAN_SECONDS, proof } from "./home-data";

/**
 * The proof bar, directly under the hero: four measured figures and the
 * three-state promise on one glass plate. Every figure is imported:
 *   checks            engine catalogue (lib/module-count)
 *   codebases         data/precision.json (the corpus, regenerated nightly)
 *   at zero blocking  the same file, rows whose blocking count is zero
 *   NodeGoat          data/home-proof.json (scripts/generate-home-proof.js)
 */
export function HomeProofBar() {
  const clean = precision.repos.filter((r) => r.blocking === 0).length;
  const figures = [
    { big: String(CHECKS), text: "deterministic checks in one unified gate" },
    { big: String(CORPUS_SIZE), text: "third-party open-source repos measured nightly" },
    { big: String(clean), text: "pinned OSS frameworks at zero blocking false alarms" },
    { big: String(proof.scan.blocking), text: `blocking findings caught in OWASP NodeGoat in ${SCAN_SECONDS} s` },
  ];
  return (
    <section className="hm-pb" aria-label="GateTest, measured">
      <div className="hm-in">
        <div className="hm-plate hm-pb-plate">
          <ul className="hm-pb-figs">
            {figures.map((f) => (
              <li key={f.text}>
                <b>{f.big}</b>
                <span>{f.text}</span>
              </li>
            ))}
          </ul>
          <ul className="hm-pb-states" aria-label="The three answers">
            <li><i className="hm-orb" aria-hidden="true" />Passed</li>
            <li data-finding><i className="hm-found-mark" aria-hidden="true" />Found</li>
            <li><i className="hm-ring" aria-hidden="true" />Not checked</li>
          </ul>
        </div>
      </div>
    </section>
  );
}
