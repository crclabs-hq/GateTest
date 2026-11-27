import Link from "next/link";
import { SUPPORT_EMAIL } from "../../lib/site-url";

/**
 * The enterprise band. Six claims, each checked against the code (the source
 * is in the comment beside it). Nothing about SSO, an SLA, SOC 2, a price, a
 * logo or a customer count: none of those is built or on record.
 */
const CLAIMS: ReadonlyArray<{ title: string; text: string }> = [
  // CLAUDE.md PRICING: Continuous and the No-Slop Gate are ORG-FLAT (ADR-011);
  // continuous-subscription-store.js findActiveByRepo matches by owner prefix.
  { title: "Covers the whole organisation", text: "Continuous and the No-Slop Gate are built org-flat: one subscription for every repository under the same owner, never per seat or per repo." },
  // src/core/report-provenance.js signs only when GATETEST_REPORT_SIGNING_KEY is set; bin/gatetest.js verify-report.
  { title: "Reports you can verify", text: "Set a signing key and every JSON report carries a signature over its findings. gatetest verify-report checks it anywhere." },
  // bin/gatetest.js --compliance help text.
  { title: "A compliance pack", text: "gatetest --compliance writes your findings filed under OWASP Top 10 and CIS Controls v8, with the raw results behind each." },
  // Doctrine 1 and 6: three-state answers; the CLI prints "not checked".
  { title: "It says what it did not check", text: "Every result is passed, found, or not checked. A check that could not run is named, never counted as a pass." },
  // bin/gatetest.js fix help (bring-your-own-key) and bin/gatetest-mcp.mjs.
  { title: "Your own AI key", text: "On the CLI and the MCP server, AI fixes run on your own key, so the spend is yours." },
  // lib/site-url SUPPORT_EMAIL, the one support address.
  { title: "A person to ask", text: `Write to ${SUPPORT_EMAIL} and tell us about your organisation. Terms are agreed per deal.` },
];

export function HomeEnterprise() {
  return (
    <section id="enterprise" className="hm-section hm-ent" aria-labelledby="hm-ent-h">
      <div className="hm-in">
        <h2 id="hm-ent-h" className="hm-h2 hm-h2-wide">Built for the organisation, not just the repository.</h2>
        <p className="hm-lede">The same engine for one developer and for a whole organisation. What changes is the evidence around it.</p>
        <ul className="hm-ent-grid">
          {CLAIMS.map((c) => (
            <li key={c.title} className="hm-plate hm-ent-card">
              <h3>{c.title}</h3>
              <p>{c.text}</p>
            </li>
          ))}
        </ul>
        <div className="hm-ctas hm-ent-ctas">
          <Link className="btn-secondary hm-btn" href="/enterprise">See Enterprise</Link>
          <a className="btn-secondary hm-btn" href={`mailto:${SUPPORT_EMAIL}?subject=GateTest%20Enterprise`}>Talk to us</a>
        </div>
      </div>
    </section>
  );
}
