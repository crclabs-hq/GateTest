"use client";

import { useState } from "react";

export type QuestionnaireStatus = "available" | "partial" | "not_available";
export type QuestionnaireCategory = { id: string; title: string; description: string };
export type QuestionnaireRow = {
  id: string;
  category: string;
  question: string;
  status: QuestionnaireStatus;
  answer: string;
  codeEvidence: string[];
};
export type SecurityQuestionnaireData = {
  schemaVersion: number;
  lastVerified: string;
  policy: string;
  categories: QuestionnaireCategory[];
  rows: QuestionnaireRow[];
};

type FilterValue = "all" | QuestionnaireStatus;

const STATUS_META: Record<QuestionnaireStatus, { cls: string; label: string }> = {
  available: { cls: "pp-orb", label: "Available" },
  partial: { cls: "pp-dia", label: "Partial" },
  not_available: { cls: "pp-ring", label: "Not available" },
};

const FILTERS: Array<{ value: FilterValue; label: string }> = [
  { value: "all", label: "All rows" },
  { value: "available", label: "Available" },
  { value: "partial", label: "Partial" },
  { value: "not_available", label: "Not available" },
];

export function QuestionnaireTable({ data }: { data: SecurityQuestionnaireData }) {
  const [filter, setFilter] = useState<FilterValue>("all");
  const counts = data.rows.reduce(
    (acc, row) => { acc[row.status] += 1; acc.all += 1; return acc; },
    { all: 0, available: 0, partial: 0, not_available: 0 },
  );

  function handleDownloadJson() {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "security-questionnaire.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <div style={{ marginTop: "clamp(24px, 3vw, 40px)" }}>
      <div className="pp-acts" style={{ marginTop: 0, marginBottom: 24, alignItems: "center", justifyContent: "space-between" }}>
        <div role="group" aria-label="Filter questionnaire by status" style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
          {FILTERS.map((f) => (
            <button
              key={f.value}
              type="button"
              aria-pressed={filter === f.value}
              onClick={() => setFilter(f.value)}
              className={filter === f.value ? "btn-primary pp-btn" : "btn-secondary pp-btn"}
              style={{ height: 42, padding: "0 18px", fontSize: 15 }}
            >
              {f.label} ({counts[f.value]})
            </button>
          ))}
        </div>
        <button type="button" onClick={handleDownloadJson} className="btn-secondary pp-btn" style={{ height: 42, padding: "0 18px", fontSize: 15 }}>
          Download JSON
        </button>
      </div>

      {data.categories.map((cat) => {
        const rows = data.rows.filter((r) => r.category === cat.id && (filter === "all" || r.status === filter));
        if (rows.length === 0) return null;
        return (
          <div key={cat.id} id={`q-${cat.id}`} className="pp-plate pp-plate-pad" style={{ marginTop: 24 }}>
            <h3>{cat.title}</h3>
            <p className="pp-body" style={{ margin: "8px 0 18px" }}>{cat.description}</p>
            <div className="pp-tablewrap">
              <table className="pp-table">
                <caption>{cat.title}: {rows.length} {rows.length === 1 ? "row" : "rows"} shown</caption>
                <thead>
                  <tr>
                    <th scope="col">Control</th>
                    <th scope="col">Status</th>
                    <th scope="col">Answer</th>
                    <th scope="col">Code evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const meta = STATUS_META[row.status];
                    return (
                      <tr key={row.id}>
                        <th scope="row" style={{ fontWeight: 500, color: "var(--ink)", textAlign: "left", minWidth: 220 }}>
                          {row.question}
                          <div className="pp-ctl" style={{ marginTop: 6, opacity: 0.75 }}>{row.id}</div>
                        </th>
                        <td>
                          <span className="pp-status">
                            <span className={meta.cls} aria-hidden="true" />
                            {meta.label}
                          </span>
                        </td>
                        <td style={{ minWidth: 260 }}>{row.answer}</td>
                        <td style={{ minWidth: 200 }}>
                          {row.codeEvidence.length > 0 ? (
                            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
                              {row.codeEvidence.map((filePath) => (
                                <li key={filePath}><code className="pp-code">{filePath}</code></li>
                              ))}
                            </ul>
                          ) : <span>Not available</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}
    </div>
  );
}
