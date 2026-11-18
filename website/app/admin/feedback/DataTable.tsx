/**
 * DataTable — the ruled table Feedback, Support, Learning and Pipeline trace
 * draw their rows with (DESIGN.md section 4: a plate is ruled, never a grid
 * of boxes). The wrapper scrolls sideways inside its panel and is a focusable
 * named region, so a keyboard reader can reach a wide table and the page
 * itself never scrolls sideways.
 *
 * An empty table is not drawn here: the <Panel> around it says "None.
 * Verified: GET … → 200, 0 rows" (VerifiedEmpty), which is the one honest
 * empty state.
 *
 * Server-safe: no hooks. Styles: ./data-screens.css (imported by each page).
 */

import type { ReactNode } from "react";

export interface Column<R> {
  /** Header text. Also names the column for assistive tech. */
  header: string;
  cell: (row: R) => ReactNode;
  /** Geist Mono (ids, rule names, hashes, timestamps, figures in a column). */
  mono?: boolean;
  /** Right-aligned figure column. */
  end?: boolean;
  /** Free text: wraps instead of holding one line. */
  wrap?: boolean;
  /** The first column of a row is its row header. */
  rowHeader?: boolean;
}

function cellClass<R>(c: Column<R>): string | undefined {
  const parts = [c.mono ? "gt-mono" : "", c.end ? "gt-end" : "", c.wrap ? "gt-wrapcell" : "gt-nowrap"].filter(Boolean);
  return parts.length ? parts.join(" ") : undefined;
}

export function DataTable<R>({
  label,
  columns,
  rows,
  rowKey,
}: {
  /** What the table lists, for the scroll region's accessible name. */
  label: string;
  columns: ReadonlyArray<Column<R>>;
  rows: ReadonlyArray<R>;
  rowKey: (row: R, index: number) => string;
}) {
  return (
    <div className="gt-dt-wrap" role="region" aria-label={label} tabIndex={0}>
      <table className="gt-dt">
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.header} scope="col" className={c.end ? "gt-end" : undefined}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={rowKey(row, i)}>
              {columns.map((c, ci) =>
                ci === 0 && c.rowHeader ? (
                  <th key={c.header} scope="row" className={cellClass(c)}>
                    {c.cell(row)}
                  </th>
                ) : (
                  <td key={c.header} className={cellClass(c)}>
                    {c.cell(row)}
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A categorical value as a pill (rule names, kinds, layers). */
export function Pill({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span className="gt-pill" title={title}>
      {children}
    </span>
  );
}
