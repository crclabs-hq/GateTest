import { HomeCopy } from "./HomeCopy";
import { proof, REPRODUCE_LINES, REPRODUCE_ONE_LINE } from "./home-data";

/** "Do not take our word for it": the real commands, one Copy, and the line the engine printed. */
export function HomeRun() {
  return (
    <section id="run" className="hm-section hm-run" aria-labelledby="hm-run-h">
      <div className="hm-in hm-two">
        <div>
          <h2 id="hm-run-h" className="hm-h2">Do not take our word for it.</h2>
          <p className="hm-lede">
            Run the same scan yourself. No account, no key, no card. It runs on your machine and your code stays
            there.
          </p>
        </div>
        <div>
          <div className="hm-plate hm-term">
            <HomeCopy text={REPRODUCE_ONE_LINE} label="the three commands" />
            <pre tabIndex={0} aria-label="Three commands to repeat the scan">
              {REPRODUCE_LINES.map((l) => (
                <span key={l} className="hm-l"><b aria-hidden="true">$</b> {l}</span>
              ))}
            </pre>
          </div>
          <p className="hm-out" data-finding>
            <i className="hm-found-mark" aria-hidden="true" />
            {proof.scan.blockingLine}
          </p>
          <p className="hm-note">
            That is the line the engine printed for NodeGoat at {proof.target.commit} with GateTest {proof.engineVersion}.
          </p>
        </div>
      </div>
    </section>
  );
}
