import type { ReactNode } from "react";

/**
 * "Where it runs": the table of surfaces (GitHub App, terminal, editor, MCP,
 * other CI hosts, any live site) kept from the previous home page. The table
 * itself is preview/_components/Runs.tsx, built from lib/distribution.ts, so
 * a surface that is gated off (the Action while its repository is private)
 * stays off here. Restyled by wrapping it in one glass plate; the rows keep
 * the site's table styles.
 */
export function HomeWhere({ children }: { children: ReactNode }) {
  return (
    <section id="where" className="hm-section hm-where" aria-labelledby="hm-where-h">
      <div className="hm-in">
        <h2 id="hm-where-h" className="hm-h2">Where it runs.</h2>
        <p className="hm-lede">One engine, the same checks everywhere. Free to run yourself.</p>
        <div className="hm-plate hm-where-plate">{children}</div>
      </div>
    </section>
  );
}
