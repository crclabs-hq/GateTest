import Link from "next/link";
import Section from "./Section";
import { moduleNameToSlug as moduleToSlug } from "@/app/regulation/catalog";

export function ArticleBreadcrumb({
  sectionLabel,
  sectionHref,
  current,
  truncateCurrent = false,
}: {
  sectionLabel: string;
  sectionHref: string;
  current: string;
  truncateCurrent?: boolean;
}) {
  return (
    <div className="section-alt relative z-10 -mb-8">
      <nav aria-label="Breadcrumb" className="mx-auto max-w-7xl px-6 pt-6 flex flex-wrap items-center gap-2 text-sm text-muted">
        <Link href="/" className="hover:text-foreground transition-colors">GateTest</Link>
        <span aria-hidden="true">/</span>
        <Link href={sectionHref} className="hover:text-foreground transition-colors">{sectionLabel}</Link>
        <span aria-hidden="true">/</span>
        <span className={truncateCurrent ? "text-foreground-secondary truncate max-w-screen-60" : "text-foreground-secondary"}>
          {current}
        </span>
      </nav>
    </div>
  );
}

export function FaqSection({ faqs }: { faqs: ReadonlyArray<{ q: string; a: string }> }) {
  return (
    <Section alt narrow title="Frequently asked questions">
      <div className="space-y-4">
        {faqs.map((f) => (
          <div key={f.q} className="card p-5">
            <h3 className="text-foreground font-semibold mb-2 leading-snug">{f.q}</h3>
            <p className="text-foreground-secondary text-sm leading-relaxed">{f.a}</p>
          </div>
        ))}
      </div>
    </Section>
  );
}

export function ModuleLinkList({ modules }: { modules: readonly string[] }) {
  return (
    <>
      {modules.map((m, i) => (
        <span key={m}>
          <Link href={`/modules/${moduleToSlug(m)}`} className="text-accent hover:text-accent-hover font-mono">{m}</Link>
          {i < modules.length - 1 ? ", " : ""}
        </span>
      ))}
    </>
  );
}
