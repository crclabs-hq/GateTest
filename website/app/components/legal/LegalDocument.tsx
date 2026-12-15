import Link from "next/link";
import type { ReactNode } from "react";
import { LEGAL_GROUPS, publishedLegalPages } from "../../legal/_pages";

/**
 * Shared renderer for every legal / policy document.
 *
 * Documents are DATA (see `app/legal/_facts.ts` and the `*-content.ts`
 * modules) rendered by this one component, so every page gets the same
 * chrome, anchor ids on every heading (deep-linkable, TOC-able), an
 * "Effective / Last updated" line, and a cross-document footer — and no
 * page needs to exceed the 300-line file cap.
 */

export type LegalBlock =
  | { p: string }
  | { h3: string }
  | { list: string[] }
  | { table: { headers: string[]; rows: string[][] } };

export interface LegalSection {
  id: string;
  heading: string;
  body: LegalBlock[];
}

export interface LegalDoc {
  title: string;
  intro?: string;
  effective: string; // ISO date
  updated?: string; // ISO date
  sections: LegalSection[];
}

/** The policy set a visitor can reach today (`app/legal/_pages.js`, the one list), then the trust page. */
export const LEGAL_NAV: { href: string; label: string; group: string }[] = [
  ...publishedLegalPages().map((p) => ({ href: p.href, label: p.label, group: p.group })),
  { href: "/trust", label: "Trust & Security", group: "Trust" },
];

/*
 * In-text links carry vertical padding and the body a 28 px line, so a link
 * inside a paragraph is a 28 px target on a phone instead of the 14 to 24 px
 * the walk measured. Padding on an inline box widens the target without
 * moving the text.
 */
const LINK = "py-1 text-[var(--v2-accent)] underline-offset-2 hover:underline";
const NAV_LINK = `inline-flex items-center min-h-9 ${LINK}`;

/** Minimal inline markup: **bold**, `code`, [text](href). No HTML. */
export function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("**")) {
      out.push(<strong key={k++} className="text-foreground">{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith("`")) {
      out.push(<code key={k++} className="text-xs bg-surface-light px-1 rounded [overflow-wrap:anywhere]">{tok.slice(1, -1)}</code>);
    } else {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      const label = lm ? lm[1] : tok;
      const href = lm ? lm[2] : "#";
      out.push(
        href.startsWith("/") || href.startsWith("#") ? (
          <Link key={k++} href={href} className={LINK}>{label}</Link>
        ) : (
          <a key={k++} href={href} className={LINK} rel="noopener noreferrer">{label}</a>
        ),
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function fmt(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

/** Column count from which a policy table stacks on narrow screens. */
const STACK_FROM_COLUMNS = 4;

function Block({ b }: { b: LegalBlock }) {
  if ("p" in b) return <p className="mt-2 first:mt-0">{inline(b.p)}</p>;
  if ("h3" in b) return <h3 className="mt-4 font-semibold text-[var(--v2-fg)]">{inline(b.h3)}</h3>;
  if ("list" in b) {
    return (
      <ul className="mt-2 list-disc pl-5 space-y-1">
        {b.list.map((li, i) => <li key={i}>{inline(li)}</li>)}
      </ul>
    );
  }
  // A table of four or more columns does not fit a phone: it used to scroll
  // sideways inside its wrapper with columns cut off and no cue. Those tables
  // use the shared stacked-row layout (globals.css .v2-table-stack): each row
  // becomes a block and every cell carries its column name.
  const stack = b.table.headers.length >= STACK_FROM_COLUMNS;
  return (
    <div className="mt-3 overflow-x-auto">
      <table className={stack ? "v2-table v2-table-stack" : "v2-table"}>
        <thead>
          <tr>
            {b.table.headers.map((h, i) => <th key={i}>{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {b.table.rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => <td key={j} data-label={stack ? b.table.headers[j] : undefined}>{inline(c)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function LegalDocument({ doc, current }: { doc: LegalDoc; current: string }) {
  return (
    <div className="v2-wrap-narrow py-12 sm:py-16">
      <h1 className="v2-h1 !text-3xl sm:!text-4xl mb-2">{doc.title}</h1>
      <p className="v2-kicker mb-1">Effective date: {fmt(doc.effective)}</p>
      {doc.updated && doc.updated !== doc.effective && (
        <p className="v2-kicker mb-1">Last updated: {fmt(doc.updated)}</p>
      )}
      {doc.intro && <p className="text-sm text-[var(--v2-muted)] mt-4 mb-6 leading-7">{inline(doc.intro)}</p>}

      <nav aria-label="Contents" className="mb-8 v2-callout">
        <p className="font-semibold text-[var(--v2-fg)] mb-2">Contents</p>
        <ol className="columns-1 sm:columns-2 gap-x-6 list-decimal pl-5 text-[var(--v2-muted)]">
          {doc.sections.map((s) => (
            <li key={s.id} className="break-inside-avoid"><a href={`#${s.id}`} className="inline-block py-2 leading-5 hover:text-[var(--v2-fg)]">{s.heading}</a></li>
          ))}
        </ol>
      </nav>

      <div className="space-y-8 text-sm text-[var(--v2-muted)] leading-7">
        {doc.sections.map((s, i) => (
          <section key={s.id} id={s.id} className="scroll-mt-24">
            <h2 className="text-lg font-semibold text-[var(--v2-fg)] mb-2">
              <a href={`#${s.id}`} className="inline-block py-1 hover:underline">{i + 1}. {s.heading}</a>
            </h2>
            {s.body.map((b, j) => <Block key={j} b={b} />)}
          </section>
        ))}
      </div>

      <nav aria-label="Legal documents" className="mt-12 pt-6 border-t border-[var(--v2-line)] text-xs text-[var(--v2-muted)]">
        <p className="mb-2 font-semibold text-[var(--v2-fg)]">Related policies</p>
        <div className="grid gap-x-8 gap-y-4 sm:grid-cols-3">
          {LEGAL_GROUPS.map((g) => (
            <div key={g}>
              <p className="v2-kicker mb-1">{g}</p>
              <ul>
                {LEGAL_NAV.filter((n) => n.group === g && n.href !== current).map((n) => (
                  <li key={n.href}><Link href={n.href} className={NAV_LINK}>{n.label}</Link></li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </nav>
    </div>
  );
}
