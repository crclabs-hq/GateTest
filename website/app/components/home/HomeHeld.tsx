import { proof, MEASURED_ON, SCAN_SECONDS, NOT_CHECKED, ticked } from "./home-data";
import { moduleLabel } from "@/app/lib/module-label";

/**
 * "Held at the gate": the real scan of OWASP NodeGoat, every figure and
 * finding read from data/home-proof.json (scripts/generate-home-proof.js).
 * Amber marks a finding and nothing else, so the blocking figure and the
 * finding squares carry data-finding (the e2e colour walk allows warm hues
 * only inside it). State is told by shape as well as colour.
 */
const SCAN_IMG = "/images/home/scan-1600.webp";
const SCAN_IMG_SMALL = "/images/home/scan-900.webp";

export function HomeHeld() {
  const s = proof.scan;
  return (
    <section id="held" className="hm-scan" aria-labelledby="hm-held">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="hm-bg hm-bg-scan" src={SCAN_IMG} srcSet={`${SCAN_IMG_SMALL} 900w, ${SCAN_IMG} 1600w`} sizes="100vw" width={1600} height={895} alt="" aria-hidden="true" loading="lazy" decoding="async" />
      <div className="hm-scan-scrim" aria-hidden="true" />
      <div className="hm-in">
        <div className="hm-scan-t">
          <h2 id="hm-held" className="hm-h2">Held at the gate.</h2>
          <p className="hm-lede">
            A real scan of OWASP NodeGoat, an app written to be insecure. {s.files} files, {s.checks} checks,{" "}
            {SCAN_SECONDS} seconds.
          </p>
          <dl className="hm-tally">
            <div data-finding><dt>Blocking findings</dt><dd className="hm-hot">{s.blocking}</dd></div>
            <div><dt>Checks passed</dt><dd>{s.passed}</dd></div>
            <div><dt>Found problems</dt><dd>{s.found}</dd></div>
            <div><dt>Not checked</dt><dd>{s.notChecked}</dd></div>
          </dl>
          <ul className="hm-plate hm-findings" aria-label={`Five of the ${s.blocking} blocking findings`}>
            {proof.findings.map((f) => (
              <li key={`${f.ruleId}:${f.file}:${f.line}`} data-finding>
                <i className="hm-found-mark" aria-hidden="true" />
                <span>
                  <b>{ticked(f.title)}</b>
                  <code>{f.file}:{f.line}</code>
                </span>
              </li>
            ))}
          </ul>
          <p className="hm-note">
            {s.notChecked === 0
              ? <>All {s.checks} checks in the {proof.examples.suite} suite ran, so none is not checked. </>
              : <>{s.notChecked} of the {s.checks} checks could not run; the report names {s.notChecked === 1 ? "it" : "them"}. </>}
            {NOT_CHECKED.kind === "deferred" && (
<<<<<<< Updated upstream
              <>The {proof.examples.suite} suite leaves the {moduleLabel(NOT_CHECKED.module)} check out; the report names it. </>
=======
              <>The suite also leaves the {NOT_CHECKED.module} check out by design; the report lists it as deferred, never as a pass. </>
>>>>>>> Stashed changes
            )}
            Measured {MEASURED_ON} with GateTest {proof.engineVersion} on {proof.target.repo.replace("https://github.com/", "")} at{" "}
            {proof.target.commit}. Time is the median of {s.durationRuns} runs on the machine that built this page and varies by machine.
          </p>
        </div>
      </div>
    </section>
  );
}
