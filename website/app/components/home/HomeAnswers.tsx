import { proof, NOT_CHECKED } from "./home-data";
import { moduleLabel } from "@/app/lib/module-label";

/**
 * Three answers, never a silent pass (CLAUDE.md Doctrine 1 and 6). Each plate
 * names a real result from the NodeGoat scan above. State is told by shape:
 * the passed orb, the found square, the not-checked ring.
 */
export function HomeAnswers() {
  const ex = proof.examples;
  return (
    <section className="hm-section hm-three" aria-labelledby="hm-three-h">
      <div className="hm-in">
        <h2 id="hm-three-h" className="hm-h2">Three answers. Never a silent pass.</h2>
        <div className="hm-states">
          <div className="hm-plate">
            <h3><i className="hm-orb" aria-hidden="true" />Passed</h3>
            <p>The check ran on your code and found nothing.</p>
            <code>{moduleLabel(ex.passed.module)}, on NodeGoat</code>
          </div>
          <div className="hm-plate" data-finding>
            <h3 className="hm-h3-found"><i className="hm-found-mark" aria-hidden="true" />Found</h3>
            <p>The exact line, the rule that fired, and the fix.</p>
            <code>{ex.found.ruleId.split(":")[0]}, {ex.found.file}:{ex.found.line}</code>
          </div>
          <div className="hm-plate">
            <h3><i className="hm-ring" aria-hidden="true" />Not checked</h3>
            <p>
              {NOT_CHECKED.kind === "deferred"
                ? "The check did not run in this suite. It is named, never counted as a pass."
                : "The check could not run. It is named, never counted as a pass."}
            </p>
            <code>
              {moduleLabel(NOT_CHECKED.module)}
              {NOT_CHECKED.kind === "deferred" ? `, deferred in the ${ex.suite} suite` : ""}
            </code>
          </div>
        </div>
      </div>
    </section>
  );
}
