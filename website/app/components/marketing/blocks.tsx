import type { ReactNode } from "react";
import { moduleLabel } from "@/app/lib/module-label";

/**
 * Body blocks shared by the stack pages (/for/nextjs, /for/nodejs,
 * /for/typescript) and any other page in the family that lists modules or
 * shows illustrative code. Severity is told by shape as well as the word:
 * an error or warning carries the amber square, because amber means a
 * finding and nothing else (DESIGN.md section 2).
 */
export interface ModuleItem {
  name: string;
  label?: string;
  note?: ReactNode;
  tag?: string;
  bullets?: string[];
}

export function ModuleGrid({ items }: { items: ModuleItem[] }) {
  return (
    <div className="mk-grid">
      {items.map((m) => (
        <div key={m.name} className="mk-glass mk-card">
          <span className="mk-mono">{m.name}{m.tag ? ` · ${m.tag}` : ""}</span>
          {m.label && <h3>{m.label}</h3>}
          {m.note && <p>{m.note}</p>}
          {m.bullets && (
            <ul className="mk-prose" style={{ paddingLeft: "1.1em", margin: "10px 0 0", fontSize: 15 }}>
              {m.bullets.map((b) => <li key={b}>{b}</li>)}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}

export interface ExampleItem {
  title?: string;
  code: string;
  module: string;
  severity?: string;
  detail?: ReactNode;
}

export function ExampleList({ items }: { items: ExampleItem[] }) {
  return (
    <div className="mk-grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 360px), 1fr))" }}>
      {items.map((e) => (
        <div key={e.code} className="mk-glass mk-card">
          <p style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
            {e.severity && <><i className="mk-found-sq" aria-hidden="true" /><span style={{ color: "var(--found-hot)" }}>{e.severity}</span></>}
            <span className="mk-mono" style={{ margin: 0 }}>{moduleLabel(e.module)}</span>
          </p>
          {e.title && <h3>{e.title}</h3>}
          <pre className="mk-mono" style={{ margin: "0 0 12px", fontSize: 13, whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--ink)" }}>{e.code}</pre>
          {e.detail && <p>{e.detail}</p>}
        </div>
      ))}
    </div>
  );
}
