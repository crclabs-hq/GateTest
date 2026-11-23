import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";
import { formatMs } from "./report-logic";
import { customerReason } from "@/app/lib/not-checked-copy";
import "./report.css";
import "./report-rows.css";

export interface CheckRow {
  name: string;
  status: "passed" | "failed" | "skipped" | "pending" | "running";
  checks: number;
  issues: number;
  duration: number;
  skipped?: string;
}

/** The mark and the word for one check: a skipped check is "not checked", never a pass. */
export function checkMark(row: Pick<CheckRow, "status" | "issues">): { glyph: GlyphState; word: string } {
  switch (row.status) {
    case "passed":
      return { glyph: "pass", word: "passed" };
    case "failed":
      return { glyph: "blocking", word: `${row.issues} issue${row.issues === 1 ? "" : "s"}` };
    case "skipped":
      return { glyph: "notChecked", word: "not checked" };
    case "running":
      return { glyph: "running", word: "running" };
    default:
      return { glyph: "queued", word: "queued" };
  }
}

/**
 * Every check that ran, with what it covered and how long it took (the
 * draft's "All checks" tab). A real table: column headers are `scope="col"`,
 * the name is the row header. A check that did not run says so in words,
 * with its reason beneath, and is never counted as a pass.
 */
export function CheckTable({ rows }: { rows: readonly CheckRow[] }) {
  return (
    <div className="rp-tw">
      <table className="rp-table" data-check-table>
        <thead>
          <tr>
            <th scope="col">Check</th>
            <th scope="col">Result</th>
            <th scope="col" className="num">Checks</th>
            <th scope="col" className="num">Time</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const m = checkMark(r);
            return (
              <tr key={r.name} data-module={r.name}>
                <th scope="row">
                  {r.name}
                  {r.status === "skipped" && r.skipped && <span className="rp-sub-row">{customerReason(r.skipped, r.name)}</span>}
                </th>
                <td><StateGlyph state={m.glyph} label={m.word} /></td>
                <td className="num">{r.status === "skipped" ? "not read" : r.checks}</td>
                <td className="num">{r.status === "skipped" ? "not read" : formatMs(r.duration)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
