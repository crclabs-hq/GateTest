import { proof, MEASURED_ON, NOT_CHECKED, ticked } from "./home-data";
import { moduleLabel } from "@/app/lib/module-label";

/**
 * "The real report": the NodeGoat result laid out the way the report reads,
 * rebuilt from data/home-proof.json (scripts/generate-home-proof.js). The
 * verdict line, the tally, each finding with the engine's own fix text, one
 * passed check and the not-checked check are all that file's values.
 * Amber appears only inside data-finding elements.
 */
export function HomeReport() {
  const s = proof.scan;
  const ex = proof.examples;
  return (
    <section id="report" className="hm-section hm-report" aria-labelledby="hm-report-h">
      <div className="hm-in">
        <h2 id="hm-report-h" className="hm-h2">The report, not a dashboard.</h2>
        <p className="hm-lede">
          What lands in your pull request and your terminal: a verdict, the exact lines, the fix, and what was not
          checked. Exports as SARIF, JUnit and JSON, and the JSON is signed.
        </p>
        <article className="hm-plate hm-rep" aria-label="A GateTest report for OWASP NodeGoat">
          <header>
            <span className="hm-rep-t">{proof.target.repo.replace("https://github.com/", "")}</span>
            <code>commit {proof.target.commit}, GateTest {proof.engineVersion}, measured {MEASURED_ON}</code>
          </header>
          <p className="hm-rep-v" data-finding><i className="hm-found-mark" aria-hidden="true" />{s.blockingLine}</p>
          <dl className="hm-tally hm-rep-tally">
            <div><dt>Passed</dt><dd>{s.passed}</dd></div>
            <div data-finding><dt>Found problems</dt><dd className="hm-hot">{s.found}</dd></div>
            <div><dt>Not checked</dt><dd>{s.notChecked}</dd></div>
            <div><dt>Files read</dt><dd>{s.files}</dd></div>
          </dl>
          <ul className="hm-rep-list" aria-label="Findings, each with its fix">
            {proof.findings.map((f) => (
              <li key={`${f.ruleId}:${f.file}:${f.line}`} data-finding>
                <i className="hm-found-mark" aria-hidden="true" />
                <div>
                  <b>{ticked(f.title)}</b>
                  <code>{f.file}:{f.line}</code>
                  <p>{ticked(f.fix ?? "")}</p>
                </div>
              </li>
            ))}
            <li>
              <i className="hm-orb" aria-hidden="true" />
              <div><b>{moduleLabel(ex.passed.module)}</b><p>Ran on the code and found nothing.</p></div>
            </li>
            <li>
              <i className="hm-ring" aria-hidden="true" />
              <div>
                <b>{moduleLabel(NOT_CHECKED.module)}</b>
                <p>{NOT_CHECKED.kind === "deferred" ? `Did not run in the ${ex.suite} suite. Named here, never counted as a pass.` : "Could not run. Named here, never counted as a pass."}</p>
              </div>
            </li>
          </ul>
        </article>
      </div>
    </section>
  );
}
