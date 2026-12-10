import Link from "next/link";
import { redirect } from "next/navigation";
import { sessionAccount } from "@/app/lib/verified-account";
import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";
import { PanelHead, PanelShell, StateCard } from "@/app/components/panel/PanelParts";
import { loadScorecards } from "./scorecard";

/**
 * /account/compliance: EU CRA and EU AI Act readiness scorecards. Readiness
 * signals, not legal advice. Every item cites its article and shows one of the
 * four states with its reason. A page request carries no scan report, so every
 * item reads "Not checked" here; `gatetest eu-readiness` renders the scored
 * card from a real scan on the customer's own machine.
 */

export const dynamic = "force-dynamic";

const GLYPH: Record<string, GlyphState> = {
  PASSED: "pass",
  BLOCKED: "blocking",
  ADVISORY: "low",
  "NOT CHECKED": "notChecked",
};
const WORD: Record<string, string> = { PASSED: "Passed", BLOCKED: "Blocked", ADVISORY: "Advisory", "NOT CHECKED": "Not checked" };

interface Item { id: string; cite: string; title: string; state: string; reasons: string[] }
interface Card { name: string; regulation: string; items: Item[] }

export default async function ComplianceReadinessPage() {
  const account = await sessionAccount();
  if (account.state === "signed_out") redirect("/login?next=%2Faccount%2Fcompliance");
  const report = loadScorecards() as { notice: string; scorecards: Record<string, Card> };
  const cards = Object.values(report.scorecards);

  return (
    <PanelShell width="narrow">
      <PanelHead title="EU readiness" sub={report.notice} />
      <StateCard kind="notChecked" title="No scan report is linked to this page">
        <p>
          Every item below is not checked until it is judged from a real scan. Run{" "}
          <code>gatetest eu-readiness</code> in your repository after a scan to score each item from your own findings and artifacts.
        </p>
      </StateCard>
      {cards.map((card) => (
        <section key={card.name} className="cp-section" aria-label={card.name}>
          <h2 className="cp-h">{card.name} <span className="cp-sub">{card.regulation}</span></h2>
          <div className="glass-card rp-card cp-card">
            <ul className="cp-rows">
              {card.items.map((i) => (
                <li key={i.id} className="cp-detail">
                  <p><b>{i.title}</b> <span className="cp-sub">{i.cite}</span></p>
                  <StateGlyph state={GLYPH[i.state] ?? "notChecked"} label={WORD[i.state] ?? "Not checked"} />
                  {i.reasons.length > 0 && <p className="cp-sub">{i.reasons.join("; ")}</p>}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ))}
      <p className="cp-foot"><Link href="/account">&larr; Account settings</Link></p>
    </PanelShell>
  );
}
