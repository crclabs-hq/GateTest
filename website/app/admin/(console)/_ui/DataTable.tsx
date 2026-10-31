"use client";

import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export interface Column<Row> {
  key: string;
  header: string;
  numeric?: boolean;
  render: (row: Row) => ReactNode;
}

interface DataTableProps<Row> {
  caption: string;
  columns: ReadonlyArray<Column<Row>>;
  rows: ReadonlyArray<Row>;
  rowKey: (row: Row) => string;
  pageSize?: number;
  onActivate?: (row: Row) => void;
  /** Shown when rows is empty: the table says it is EMPTY, not blank. */
  emptyText?: string;
}

/** Keyboard-navigable (Up/Down/Home/End/PageUp/PageDown/Enter), paginated, sticky header. */
export function DataTable<Row>({ caption, columns, rows, rowKey, pageSize = 25, onActivate, emptyText }: DataTableProps<Row>) {
  const [page, setPage] = useState(0);
  const body = useRef<HTMLTableSectionElement>(null);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, pages - 1);
  const slice = rows.slice(safePage * pageSize, (safePage + 1) * pageSize);

  if (rows.length === 0) {
    return <div className="mc-table-wrap"><p className="mc-table-empty" role="status">EMPTY: {emptyText ?? "No rows."}</p></div>;
  }

  const focusRow = (i: number) => {
    const els = body.current?.querySelectorAll<HTMLTableRowElement>("tr");
    els?.[Math.max(0, Math.min(i, els.length - 1))]?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLTableRowElement>, i: number, row: Row) => {
    const moves: Record<string, number> = {
      ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: slice.length - 1,
      PageDown: i + 10, PageUp: i - 10,
    };
    if (e.key in moves) {
      e.preventDefault();
      focusRow(moves[e.key]);
    } else if (e.key === "Enter" && onActivate) {
      e.preventDefault();
      onActivate(row);
    }
  };

  return (
    <div className="mc-table-wrap">
      <div className="mc-table-scroll" tabIndex={-1}>
        <table className="mc-table">
          <caption className="mc-sr">{caption}</caption>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} scope="col" data-num={c.numeric ? "" : undefined}>{c.header}</th>
              ))}
            </tr>
          </thead>
          <tbody ref={body}>
            {slice.map((row, i) => (
              <tr key={rowKey(row)} tabIndex={i === 0 ? 0 : -1} onKeyDown={(e) => onKey(e, i, row)}>
                {columns.map((c) => (
                  <td key={c.key} data-num={c.numeric ? "" : undefined}>{c.render(row)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mc-table-foot">
        <span className="mc-num" aria-live="polite">
          Page {safePage + 1} of {pages} ({rows.length} rows)
        </span>
        <span>
          <button type="button" className="mc-link-btn" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>
            Previous
          </button>{" "}
          <button type="button" className="mc-link-btn" disabled={safePage >= pages - 1} onClick={() => setPage(safePage + 1)}>
            Next
          </button>
        </span>
      </div>
    </div>
  );
}
