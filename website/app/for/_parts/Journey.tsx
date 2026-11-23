import Link from "next/link";
import { CLI_QUICK_COMMAND } from "@/app/lib/distribution";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import { proof } from "@/app/components/home/home-data";
import { PaidOnly } from "@/app/components/ScanCta";
import { BuyLink, buyPrice } from "@/app/components/BuyLink";

/**
 * "Where you are on the journey": three real paths, each with a real artifact.
 *   - the CLI line is the site's one definition (distribution.ts);
 *   - the pull-request comment headline and footer are the exact strings in
 *     lib/public-pr-comment.js; its findings are NodeGoat findings read from
 *     data/home-proof.json;
 *   - the signed-report excerpt is the shape report-provenance.js writes when
 *     GATETEST_REPORT_SIGNING_KEY is set (values are placeholders, said so).
 * The Continuous offer in the growing-team path is the on-sale state: its
 * price is the tier table's (lib/checkout-tiers.ts, through BuyLink) and the
 * whole offer sits inside PaidOnly, the one sales switch.
 */
export function Journey({ org = "organization" }: { org?: string }) {
  const f = proof.findings.slice(0, 2);
  return (
    <section className="fc-sec" aria-labelledby="fc-journey">
      <div className="hm-in">
        <h2 id="fc-journey" className="fc-h2 font-display">Where you are on the journey</h2>
        <p className="fc-intro">Three ways in, from one command today to a signed record for your whole {org}. Start where your team is today.</p>
        <div className="fc-paths">
          <article className="hm-plate fc-path" aria-labelledby="fc-p1">
            <p className="fc-path-tag">First scan</p>
            <h3 id="fc-p1">One command. No account.</h3>
            <p>Free to run on your own machine. The report lists what passed, what it found and what it could not check.</p>
            <pre className="fc-art" aria-label="Command to run"><code>{CLI_QUICK_COMMAND}</code></pre>
            <Link className="fc-path-go" href="/quickstart">Open the quickstart<span className="sr-only"> for your first scan</span></Link>
          </article>

          <article className="hm-plate fc-path" aria-labelledby="fc-p2">
            <p className="fc-path-tag">Growing team</p>
            <h3 id="fc-p2">A gate on every pull request.</h3>
            <p>The CI gate and the GitHub App comment on the change itself, with only the new findings. On public repositories that is free. Continuous scans every push across every repository under your organisation.</p>
            <PaidOnly>
              <p><b>{buyPrice("continuous")}</b> for the whole organisation: no per-seat and no per-repository charge.</p>
              <BuyLink tier="continuous" label="Start Continuous" price={false} className="fc-path-go" />
            </PaidOnly>
            <div className="fc-art fc-art-comment" role="group" aria-label="Shape of a pull request comment">
              <b>&#9632; GateTest — {f.length} new findings in this change</b>
              <ul>
                {f.map((x) => (<li key={`${x.file}:${x.line}`}><code>{x.file}:{x.line}</code></li>))}
              </ul>
              <small>GateTest is free on public repositories. Install it on your own repositories · wrong or unhelpful result? tell us: {SUPPORT_EMAIL}</small>
            </div>
            <Link className="fc-path-go" href="/integrations">See the integrations<span className="sr-only"> for CI and pull requests</span></Link>
          </article>

          <article className="hm-plate fc-path" aria-labelledby="fc-p3">
            <p className="fc-path-tag">Enterprise</p>
            <h3 id="fc-p3">{org === "organisation" ? "Organisation" : "Organization"}-wide, with a record.</h3>
            <p>Signed reports, the compliance evidence pack and org-wide scanning, scoped with you. Assurance modes (manual, assisted, autopilot) are coming and in design. Write to <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.</p>
            <pre className="fc-art" aria-label="Shape of a signed report"><code>{`"signature": {
  "algorithm": "HMAC-SHA256",
  "keyId": "<12 hex characters>",
  "signature": "<hex digest>"
}
$ gatetest verify-report <file>`}</code></pre>
            <Link className="fc-path-go" href="/enterprise">Read about Enterprise<span className="sr-only"> and the signed reports</span></Link>
          </article>
        </div>
        <p className="fc-fine">The two report excerpts show shape only: the comment lists real NodeGoat findings, and the signature values are placeholders. A report is signed when you set a signing key; without one it says so.</p>
      </div>
    </section>
  );
}
