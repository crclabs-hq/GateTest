/**
 * The Verdict card: the six layers a verdict can name as pills, the one that
 * applies lit, then the headline, the rationale and "Recommended next". With
 * no run it says so and shows no layer lit: an empty verdict is never drawn
 * as a result. The copy buttons are in the card footer and act only on a run.
 *
 * Triage never acts on the verdict; it presents heuristic findings and the
 * operator decides.
 */

import { Mark } from "../_ui";
import { LAYERS, type TriageResponse } from "./triage-types";

export type Copied = false | "markdown" | "all";

interface Props {
  result: TriageResponse | null;
  copied: Copied;
  onCopyAll: () => void;
  onCopyMarkdown: () => void;
}

export function VerdictCard({ result, copied, onCopyAll, onCopyMarkdown }: Props) {
  const verdict = result?.verdict ?? null;
  return (
    <section className="gt-panel gt-tr-verdict" aria-labelledby="gt-tr-verdict-h">
      <div className="gt-panel-h">
        <h2 id="gt-tr-verdict-h">Verdict</h2>
        <span className="gt-read-stamp">{result ? `${(result.durationMs / 1000).toFixed(1)}s` : "no run yet"}</span>
      </div>
      <div className="gt-a-b">
        <ul className="gt-a-pills" aria-label="Layers a verdict can name">
          {LAYERS.map((layer) => (
            <li key={layer} className="gt-a-pill" data-on={verdict?.layer === layer ? "true" : undefined} aria-current={verdict?.layer === layer ? "true" : undefined}>
              {layer}
            </li>
          ))}
          {verdict && <li className="gt-a-pill">{verdict.confidence} confidence</li>}
        </ul>
        {verdict ? (
          <div className="gt-tr-says">
            <h3 className="gt-tr-headline">{verdict.headline}</h3>
            <p className="gt-tr-why">{verdict.rationale}</p>
            <div className="gt-tr-next">
              <div className="gt-tr-next-l">Recommended next</div>
              <div>{verdict.recommendedNext}</div>
            </div>
          </div>
        ) : (
          <p className="gt-a-none gt-tr-empty">
            <Mark kind="notrun" />
            <span>Run a triage to get one layer, a confidence level and the findings behind it.</span>
          </p>
        )}
      </div>
      <div className="gt-a-foot">
        <button type="button" onClick={onCopyAll} disabled={!result} className="gt-admin-btn gt-admin-btn-primary" title="Copy verdict + every layer + every finding as plain text">
          {copied === "all" ? "Copied" : "Copy all findings"}
        </button>
        <button type="button" onClick={onCopyMarkdown} disabled={!result} className="gt-admin-btn" title="Copy the markdown summary only">
          {copied === "markdown" ? "Copied" : "Copy markdown"}
        </button>
      </div>
    </section>
  );
}
