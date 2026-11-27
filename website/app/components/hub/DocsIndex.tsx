"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { DOCS_ENTRIES, DOCS_GROUPS, type DocsEntry } from "@/app/lib/docs-catalog";

/**
 * The searchable index of the documentation. It renders every entry on the
 * server (so a crawler, a reader with scripts off and the first paint all see
 * the full list) and filters in the browser as the visitor types. A search with
 * no match says so and offers the way back; it never shows a blank page.
 */

function matches(e: DocsEntry, terms: string[]): boolean {
  const hay = `${e.title} ${e.summary} ${e.keywords.join(" ")} ${e.href}`.toLowerCase();
  return terms.every((t) => hay.includes(t));
}

export default function DocsIndex() {
  const [query, setQuery] = useState("");
  const terms = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const shown = useMemo(() => DOCS_ENTRIES.filter((e) => matches(e, terms)), [terms]);
  const searching = terms.length > 0;

  return (
    <div>
      <form className="hb-search" role="search" onSubmit={(ev) => ev.preventDefault()}>
        <input
          type="search"
          name="q"
          value={query}
          onChange={(ev) => setQuery(ev.target.value)}
          placeholder="Search the docs: baseline, sarif, ignore, mcp"
          aria-label="Search the docs"
          autoComplete="off"
          spellCheck={false}
        />
        {searching && (
          <button type="button" className="btn-secondary" onClick={() => setQuery("")}>Clear</button>
        )}
      </form>
      <p className="hb-search-note" role="status" aria-live="polite">
        {searching ? `${shown.length} of ${DOCS_ENTRIES.length} pages match.` : `${DOCS_ENTRIES.length} pages, in four groups.`}
      </p>

      {searching && shown.length === 0 ? (
        <div className="hb-empty">
          <span className="hm-ring" aria-hidden="true" />
          <div>
            <p>No page matches &ldquo;{query.trim()}&rdquo;. Try a shorter word such as &ldquo;config&rdquo; or &ldquo;api&rdquo;, or browse every page.</p>
            <button type="button" className="btn-secondary" onClick={() => setQuery("")}>Show every page</button>
          </div>
        </div>
      ) : (
        <div className="hb-index">
          {DOCS_GROUPS.map((g) => {
            const entries = shown.filter((e) => e.group === g.id);
            if (entries.length === 0) return null;
            return (
              <section key={g.id} className="hb-index-group" aria-labelledby={`idx-${g.id}`}>
                <h3 id={`idx-${g.id}`}>{g.title}</h3>
                <p>{g.lede}</p>
                <ul className="hb-entries">
                  {entries.map((e) => (
                    <li key={e.href}>
                      <Link href={e.href} className="hb-entry hm-plate">
                        <b>{e.title}</b>
                        <span>{e.summary}</span>
                        <code>{e.href}</code>
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
