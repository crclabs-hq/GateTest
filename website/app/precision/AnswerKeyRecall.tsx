export type AnswerKeyDatasetRow = {
  id: string; title: string; language: string; url: string | null; sha: string | null;
  date: string | null; engineVersion: string | null; status: string; trusted: boolean;
  caught: number | null; scoredVulnerable: number | null; notCheckedVulnerable: number | null;
  totalVulnerable: number | null; scoredRecall: number | null; matcher: string;
};
export type AnswerKeyClassRow = {
  cwe: string; name: string; status: string; caught: number | null;
  scoredVulnerable: number; notCheckedVulnerable: number; recall: number | null; coverageNote: string | null;
};
export type AnswerKeyRecallView = {
  verified: boolean; status: "PASSED" | "BLOCKED" | "NOT CHECKED";
  generatedDate: string | null; source: string | null; methodNote: string; caveat: string | null;
  totals: { datasetsScored: number; caught: number; notCheckedVulnerable: number; totalVulnerable: number } | null;
  datasets: AnswerKeyDatasetRow[]; classes: AnswerKeyClassRow[];
};

const label = "v2-kicker text-[var(--v2-accent)] mb-4";
const numCell = "v2-mono text-right";
const pct = (v: number | null) => (v === null ? "NOT CHECKED" : `${(v * 100).toFixed(1)}%`);

export default function AnswerKeyRecall({ view }: { view: AnswerKeyRecallView }) {
  return (
    <section className="mt-12" aria-labelledby="answer-key-recall-heading" data-answer-key-recall-status={view.status}>
      <h2 id="answer-key-recall-heading" className={label}>Answer-key recall &mdash; external benchmarks by dataset and vulnerability class</h2>
      <p className="text-foreground-secondary max-w-[66ch] leading-relaxed mb-4">{view.methodNote}</p>
      {view.verified && view.totals ? (
        <>
          <div className="overflow-x-auto">
            <table className="v2-table v2-table-stack">
              <thead>
                <tr>
                  <th>Dataset</th><th>Language</th><th>Measured</th><th className="text-right">Caught / Vulnerable</th>
                  <th className="text-right">Scored recall</th><th className="text-right">Unmapped (NOT CHECKED)</th><th>Status</th>
                </tr>
              </thead>
              <tbody>
                {view.datasets.map((d) => (
                  <tr key={d.id}>
                    <td data-label="Dataset" className="font-medium">
                      {d.title}
                      {d.url && d.sha ? <a href={`${d.url.replace(/\.git$/, "")}/commit/${d.sha}`} className="ml-2 v2-mono text-2xs text-[var(--v2-muted)] hover:text-[var(--v2-accent)] transition-colors" rel="noopener">{d.sha.slice(0, 8)}</a> : null}
                    </td>
                    <td data-label="Language">{d.language}</td>
                    <td data-label="Measured" className="v2-mono text-[var(--v2-muted)]">{d.date ? `${d.date}${d.engineVersion ? ` (v${d.engineVersion})` : ""}` : "NOT CHECKED"}</td>
                    <td data-label="Caught / Vulnerable" className={`${numCell} ${d.caught === 0 ? "text-[var(--v2-warn)]" : "text-[var(--v2-fg)]"}`}>
                      {d.status === "scored" && d.caught !== null && d.totalVulnerable !== null ? `${d.caught} of ${d.totalVulnerable}` : "NOT CHECKED"}
                    </td>
                    <td data-label="Scored recall" className={numCell}>{d.status === "scored" ? pct(d.scoredRecall) : "NOT CHECKED"}</td>
                    <td data-label="Unmapped (NOT CHECKED)" className={`${numCell} text-[var(--v2-muted)]`}>{d.status === "scored" && d.notCheckedVulnerable !== null ? d.notCheckedVulnerable : "NOT CHECKED"}</td>
                    <td data-label="Status" className="text-[var(--v2-muted)]">{d.status === "scored" ? d.matcher : "NOT CHECKED"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <h3 className="mt-8 mb-3 text-sm font-medium text-[var(--v2-fg)]">Recall by vulnerability class (CWE)</h3>
          <div className="overflow-x-auto">
            <table className="v2-table v2-table-stack">
              <thead>
                <tr>
                  <th>CWE</th><th>Vulnerability class</th><th className="text-right">Caught / Scored</th>
                  <th className="text-right">Recall</th><th className="text-right">Unmapped (NOT CHECKED)</th><th>Status</th>
                </tr>
              </thead>
              <tbody>
                {view.classes.map((c) => (
                  <tr key={c.cwe}>
                    <td data-label="CWE" className="v2-mono font-medium">{c.cwe}</td>
                    <td data-label="Vulnerability class">{c.name}</td>
                    <td data-label="Caught / Scored" className={numCell}>{c.status === "scored" && c.caught !== null ? `${c.caught} of ${c.scoredVulnerable}` : "NOT CHECKED"}</td>
                    <td data-label="Recall" className={numCell}>{c.status === "scored" ? pct(c.recall) : "NOT CHECKED"}</td>
                    <td data-label="Unmapped (NOT CHECKED)" className={`${numCell} text-[var(--v2-muted)]`}>{c.notCheckedVulnerable}</td>
                    <td data-label="Status" className="text-[var(--v2-muted)]">{c.status === "scored" ? "scored" : (c.coverageNote ?? "NOT CHECKED")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-4 text-sm text-[var(--v2-muted)] max-w-[66ch] leading-relaxed">
            Generated {view.generatedDate ?? "unknown"} by <code className="font-mono">{view.source ?? "answer-key-recall"}</code>:{" "}
            <span className="v2-mono text-[var(--v2-fg)]">{view.totals.caught} of {view.totals.totalVulnerable}</span> vulnerable cases across{" "}
            <span className="v2-mono text-[var(--v2-fg)]">{view.totals.datasetsScored}</span> scored dataset(s) (
            <span className="v2-mono text-[var(--v2-fg)]">{view.totals.notCheckedVulnerable}</span> unmapped NOT CHECKED). {view.caveat ?? ""}
          </p>
        </>
      ) : (
        <p className="text-sm text-warning max-w-[66ch] leading-relaxed">
          {view.status === "BLOCKED"
            ? "Answer-key recall: BLOCKED — benchmark figures failed honesty verification and are withheld."
            : "Answer-key recall: NOT CHECKED — benchmark figures are withheld until the generated answer-key artifact passes verification."}
        </p>
      )}
    </section>
  );
}
