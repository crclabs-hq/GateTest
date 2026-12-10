import Link from "next/link";
import type { LegalBlock, LegalDoc } from "../components/legal/LegalDocument";
import { inline } from "../components/legal/LegalDocument";
import { contentMetadata } from "../lib/seo/schema";
import { F, mailto } from "../legal/terms/terms-facts";
import PrintCompendiumButton from "./PrintCompendiumButton";
import { ENTERPRISE_MSA_DOC } from "./enterprise-msa-doc";
import { EVIDENCE_LEDGER_DOC } from "./evidence-ledger-doc";

import { DOC as TERMS_DOC } from "../legal/terms/terms-content";
import { DOC as AUP_DOC } from "../legal/acceptable-use/acceptable-use-content";
import { DOC as SLA_DOC } from "../legal/sla/sla-content";
import { DOC as REFUNDS_DOC } from "../legal/refunds/refunds-content";
import { DOC as DMCA_DOC } from "../legal/dmca/dmca-content";
import { DOC as PRIVACY_DOC } from "../legal/privacy/privacy-content";
import { DOC as COOKIES_DOC } from "../legal/cookies/cookies-content";
import { DOC as DPA_DOC } from "../legal/dpa/dpa-content";
import { DOC as SUBPROCESSORS_DOC } from "../legal/sub-processors/sub-processors-content";
import { DOC as DO_NOT_SELL_DOC } from "../legal/do-not-sell/do-not-sell-content";
import { DOC as CALIFORNIA_DOC } from "../legal/california-notice/california-notice-content";
import { DOC as CHILDREN_DOC } from "../legal/children/children-content";
import { DOC as SECURITY_DOC } from "../legal/security/security-content";
import { DOC as AI_TRANSPARENCY_DOC } from "../legal/ai-transparency/ai-transparency-content";
import { DOC as ACCESSIBILITY_DOC } from "../legal/accessibility/accessibility-content";

export const metadata = contentMetadata({
  title: "Complete Legal Compendium (Word-for-Word) — GateTest",
  description: "Every published GateTest legal policy, Enterprise MSA framework, and server-side refund evidence disclosure rendered word-for-word on one printable page for customers, enterprise procurement, and legal counsel.",
  path: "/legal-compendium",
});

interface CompendiumEntry {
  id: string;
  href: string | null;
  category: "Core Commercial & Enterprise" | "Privacy & Data Protection" | "Security, Trust & Evidence";
  doc: LegalDoc;
}

const COMPENDIUM: CompendiumEntry[] = [
  { id: "doc-terms", href: "/legal/terms", category: "Core Commercial & Enterprise", doc: TERMS_DOC },
  { id: "doc-enterprise-msa", href: null, category: "Core Commercial & Enterprise", doc: ENTERPRISE_MSA_DOC },
  { id: "doc-refunds", href: "/legal/refunds", category: "Core Commercial & Enterprise", doc: REFUNDS_DOC },
  { id: "doc-sla", href: "/legal/sla", category: "Core Commercial & Enterprise", doc: SLA_DOC },
  { id: "doc-acceptable-use", href: "/legal/acceptable-use", category: "Core Commercial & Enterprise", doc: AUP_DOC },
  { id: "doc-dmca", href: "/legal/dmca", category: "Core Commercial & Enterprise", doc: DMCA_DOC },

  { id: "doc-privacy", href: "/legal/privacy", category: "Privacy & Data Protection", doc: PRIVACY_DOC },
  { id: "doc-dpa", href: "/legal/dpa", category: "Privacy & Data Protection", doc: DPA_DOC },
  { id: "doc-sub-processors", href: "/legal/sub-processors", category: "Privacy & Data Protection", doc: SUBPROCESSORS_DOC },
  { id: "doc-cookies", href: "/legal/cookies", category: "Privacy & Data Protection", doc: COOKIES_DOC },
  { id: "doc-do-not-sell", href: "/legal/do-not-sell", category: "Privacy & Data Protection", doc: DO_NOT_SELL_DOC },
  { id: "doc-california-notice", href: "/legal/california-notice", category: "Privacy & Data Protection", doc: CALIFORNIA_DOC },
  { id: "doc-children", href: "/legal/children", category: "Privacy & Data Protection", doc: CHILDREN_DOC },

  { id: "doc-evidence-ledger", href: null, category: "Security, Trust & Evidence", doc: EVIDENCE_LEDGER_DOC },
  { id: "doc-security", href: "/legal/security", category: "Security, Trust & Evidence", doc: SECURITY_DOC },
  { id: "doc-ai-transparency", href: "/legal/ai-transparency", category: "Security, Trust & Evidence", doc: AI_TRANSPARENCY_DOC },
  { id: "doc-accessibility", href: "/legal/accessibility", category: "Security, Trust & Evidence", doc: ACCESSIBILITY_DOC },
];

function fmt(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

function CompendiumBlock({ b }: { b: LegalBlock }) {
  if ("p" in b) return <p className="mt-2 first:mt-0">{inline(b.p)}</p>;
  if ("h3" in b) return <h4 className="mt-4 font-semibold text-[var(--v2-fg)]">{inline(b.h3)}</h4>;
  if ("list" in b) {
    return (
      <ul className="mt-2 list-disc pl-5 space-y-1">
        {b.list.map((li, i) => <li key={i}>{inline(li)}</li>)}
      </ul>
    );
  }
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="v2-table">
        <thead>
          <tr>{b.table.headers.map((h, i) => <th key={i}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {b.table.rows.map((r, i) => (
            <tr key={i}>{r.map((c, j) => <td key={j}>{inline(c)}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function LegalCompendiumPage() {
  return (
    <main className="v2-wrap-narrow py-12 sm:py-16">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-6">
        <div>
          <p className="v2-kicker mb-1">Complete Word-for-Word Legal Compendium</p>
          <h1 className="v2-h1 !text-3xl sm:!text-4xl mb-2">{F.LEGAL_ENTITY} Legal Suite &amp; Enterprise MSA</h1>
          <p className="text-sm text-[var(--v2-muted)] max-w-2xl leading-relaxed">
            Every published policy, Enterprise Master Subscription Agreement term, and server-side refund evidence disclosure rendered word-for-word from the single code-verified source of truth. Governing law: {F.GOVERNING_LAW} (venue: {F.VENUE}). Revision date: {fmt(F.POLICY_SET_DATE)}.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 print:hidden">
          <PrintCompendiumButton />
          <Link
            href="/legal"
            className="inline-flex items-center justify-center rounded-full border border-border px-4 py-2 text-sm text-muted hover:text-foreground transition-colors"
          >
            Legal index
          </Link>
        </div>
      </div>

      <nav aria-label="Compendium contents" className="my-8 rounded-xl border border-border bg-[var(--surface-solid)] p-5">
        <p className="text-xs font-semibold uppercase tracking-wide text-muted mb-3">
          Included Documents ({COMPENDIUM.length} Word-for-Word)
        </p>
        <ol className="grid sm:grid-cols-2 gap-x-8 gap-y-2 text-sm">
          {COMPENDIUM.map((entry, idx) => (
            <li key={entry.id}>
              <a href={`#${entry.id}`} className="text-[var(--v2-accent)] hover:underline">
                {idx + 1}. {entry.doc.title}
              </a>
            </li>
          ))}
        </ol>
      </nav>

      <div className="space-y-16">
        {COMPENDIUM.map((entry, idx) => (
          <article key={entry.id} id={entry.id} className="scroll-mt-24 border-t border-border pt-10 first:border-t-0 first:pt-0">
            <div className="flex flex-wrap items-baseline justify-between gap-2 mb-2">
              <p className="v2-kicker">{entry.category} — Document {idx + 1} of {COMPENDIUM.length}</p>
              {entry.href && (
                <Link href={entry.href} className="print:hidden text-xs text-[var(--v2-accent)] hover:underline">
                  Standalone page ({entry.href})
                </Link>
              )}
            </div>
            <h2 className="text-2xl sm:text-3xl font-semibold text-foreground mb-1">{entry.doc.title}</h2>
            <p className="text-xs text-muted mb-4">
              Effective: {fmt(entry.doc.effective)}
              {entry.doc.updated && entry.doc.updated !== entry.doc.effective ? ` · Last updated: ${fmt(entry.doc.updated)}` : ""}
            </p>
            {entry.doc.intro && (
              <p className="text-sm text-[var(--v2-muted)] leading-7 mb-6">{inline(entry.doc.intro)}</p>
            )}
            <div className="space-y-7 text-sm text-[var(--v2-muted)] leading-7">
              {entry.doc.sections.map((sec, sIdx) => (
                <section key={`${entry.id}-${sec.id}`} id={`${entry.id}-${sec.id}`}>
                  <h3 className="text-base font-semibold text-[var(--v2-fg)] mb-2">
                    {sIdx + 1}. {sec.heading}
                  </h3>
                  {sec.body.map((b, bi) => <CompendiumBlock key={bi} b={b} />)}
                </section>
              ))}
            </div>
          </article>
        ))}
      </div>

      <footer className="mt-16 border-t border-border pt-6 text-xs text-muted">
        <p>
          Questions for legal counsel, enterprise procurement, or privacy officers: {inline(mailto("Legal Compendium Enquiry"))}.
          Gated statutory notices (Impressum and Corporate Compliance) unlock automatically when registered company facts are published in `_facts.js`.
        </p>
      </footer>
    </main>
  );
}
