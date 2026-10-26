/**
 * VerdictHeadline — rule zero, rendered (docs/admin-audit/05-synthesis.md
 * §0, §3). The decision is lib/admin-verdict.ts; this only draws it.
 *
 * The headline carries a mark only when the verdict has one, and the pass
 * mark only for "Gate held". "How is this decided?" prints the rules from
 * the same module that applies them (VERDICT_RULES), so the explanation
 * cannot drift from the behaviour.
 *
 * Server-safe: no hooks.
 */

import type { ReactNode } from "react";
import { VERDICT_RULES, type Verdict } from "../../lib/admin-verdict";
import { Mark } from "./Mark";

export function VerdictHeadline({ verdict, stamp }: { verdict: Verdict; stamp?: ReactNode }) {
  return (
    <section className="gt-verdict" data-verdict={verdict.kind} aria-labelledby="gt-verdict-h">
      <div className="gt-verdict-lbl">
        <span>Gate verdict</span>
        {stamp ? <span className="gt-verdict-stamp">{stamp}</span> : null}
        <details className="gt-verdict-how">
          <summary>How is this decided?</summary>
          <ol>
            {VERDICT_RULES.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ol>
        </details>
      </div>
      <h2 className="gt-verdict-h" id="gt-verdict-h">
        {verdict.mark ? <Mark kind={verdict.mark} /> : null}
        <span>{verdict.headline}</span>
      </h2>
      <p className="gt-verdict-why">{verdict.why}</p>
      {verdict.partial ? <p className="gt-verdict-partial">{verdict.partial}</p> : null}
    </section>
  );
}
