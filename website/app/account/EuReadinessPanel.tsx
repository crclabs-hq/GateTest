import { getDb } from "@/app/lib/db";
import { PanelMessage, StateCard } from "@/app/components/panel/PanelParts";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { loadAccountEuReadiness } = require("@/app/lib/account-eu-readiness") as { loadAccountEuReadiness: (sql: unknown, email: string) => Promise<Loaded> };

interface Finding { id: string; file: string | null; line: number | null }
interface Item { id: string; cite: string; title: string; state: string; reasons: string[]; evidence: { findings: Finding[] } }
interface Card { name: string; regulation: string; items: Item[] }
interface Loaded {
  state: "ready" | "not_checked"; reason?: string; withheld?: string | null;
  basis?: { repo: string; completedAt: string; commitNote: string };
  report?: { notice: string; scorecards: Record<string, Card> };
}

const where = (f: Finding) => (f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "");

/** The EU AI Act and EU CRA readiness card on /account: the signed-in account's latest finished scan of a repository it owns, judged by the engine builder. */
export default async function EuReadinessPanel({ email }: { email: string | null }) {
  let data: Loaded;
  try {
    data = email ? await loadAccountEuReadiness(getDb(), email) : { state: "not_checked", reason: "Your e-mail is not verified, so no scan is read." };
  } catch { // error-ok: shown as NOT CHECKED below, never an empty pass
    data = { state: "not_checked", reason: "Your scans could not be read, so nothing is shown as passed." };
  }
  if (data.state !== "ready" || !data.report || !data.basis) {
    return (
      <StateCard kind="notChecked" title="EU readiness: not checked">
        <p>{data.reason}</p>
        <p className="cp-foot">Readiness evidence only. Not legal advice.</p>
      </StateCard>
    );
  }
  return (
    <section className="glass-card rp-card cp-card" aria-labelledby="eu-readiness-h">
      <h2 id="eu-readiness-h" className="cp-title" data-size="md">EU AI Act and EU CRA readiness</h2>
      <p className="cp-foot">
        Based on <code>{data.basis.repo}</code>, scanned {data.basis.completedAt.slice(0, 10)}. {data.basis.commitNote} {data.report.notice}
      </p>
      {data.withheld && <PanelMessage tone="found">This scan was partial ({data.withheld.toLowerCase().replace("_", " ")}); items that depend on a module that did not run are not checked.</PanelMessage>}
      {Object.values(data.report.scorecards).map((c) => (
        <ul key={c.name} className="cp-links" aria-label={`${c.name}, ${c.regulation}`}>
          {c.items.map((i) => (
            <li key={i.id}>
              <b>{i.title}</b>
              <span className="d">
                {c.name}, {i.cite}: {i.state === "NOT CHECKED" ? "Not checked" : i.state.charAt(0) + i.state.slice(1).toLowerCase()}
                {i.reasons.length > 0 && ` (${i.reasons.join("; ")})`}
                {i.evidence.findings.length > 0 && ` Findings: ${i.evidence.findings.map((f) => f.id + where(f)).join(", ")}`}
              </span>
            </li>
          ))}
        </ul>
      ))}
    </section>
  );
}
