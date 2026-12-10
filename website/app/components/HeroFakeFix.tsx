/**
 * Lead message under the hero (GT-F.53, Craig decision D-O): the fake-fix
 * detector. Everything printed here was captured by running the shipped
 * module on a fixture diff:
 *
 *   gatetest --module fakeFixDetector --project <fixture> --json
 *
 * The fixture commit weakens one test (`test.skip`, a weakened assertion) and
 * swallows an error in an empty catch block instead of fixing `parsePrice`. Rule ids,
 * files, lines and messages live in HeroFakeFixSample.json and are checked
 * against a live run by tests/fake-fix-hero-sample.test.js. The rules are the pattern engine in
 * src/modules/fake-fix-detector.js and their standing is "unproven", so the
 * module reports warnings and the gate says PASSED: shown as it ran, not as a
 * blocking claim. No model is called by the pattern engine.
 */
import sample from "./HeroFakeFixSample.json";

const COMMAND = sample.command;
const SAMPLE = sample.findings;

export function HeroFakeFix() {
  return (
    <section id="fake-fix" className="hm-scan" aria-labelledby="hm-fakefix">
      <div className="hm-in">
        <div className="hm-scan-t">
          <h2 id="hm-fakefix" className="hm-h2">Did the fix fix it, or hide it?</h2>
          <p className="hm-lede">
            The fake-fix detector reads the diff of a change that claims to fix a bug and flags the symptom patches:
            a skipped test, a weakened assertion, an error swallowed by an empty catch, a stubbed return, a lowered threshold.
            The pattern engine is deterministic and needs no API key.
          </p>
          <pre className="hm-term" aria-label="Fake-fix detector output on a fixture diff">
            <code>
              <span>$ {COMMAND}</span>{"\n"}
              {SAMPLE.map((f) => (
                <span key={f.ruleId + f.line} data-finding>
                  {f.file}:{f.line}  {f.ruleId}{"\n"}  {f.message}{"\n"}
                </span>
              ))}
            </code>
          </pre>
          <p className="hm-note">
            Captured from a fixture commit that skips a failing test and wraps the parser in an empty catch. These are
            warnings: the rules are advisory until their measured precision proves them, so the gate reads PASSED and
            prints each one. Add <code>.gatetestignore</code> lines for any you judge wrong. Test-integrity rules
            (assertion-removed, test-skipped, test-focused, test-count-drop, exit-shortcut, snapshot-rewritten,
            scoring-edited) live in <code>src/core/test-integrity-catalog.js</code>.
          </p>
        </div>
      </div>
    </section>
  );
}
