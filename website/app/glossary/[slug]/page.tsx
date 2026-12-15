import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getAllGlossarySlugs, getGlossaryBySlug, getRelatedGlossary } from "../glossary-catalog";
import { contentMetadata, definedTermSchema, faqSchema, breadcrumbSchema, jsonLd } from "../../lib/seo/schema";
import PageHero from "../../components/site/PageHero";
import Section from "../../components/site/Section";
import { ArticleBreadcrumb, FaqSection, ModuleLinkList } from "../../components/site/ContentArticleParts";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { ScanCta, PaidOnly } from "@/app/components/ScanCta";

interface PageParams { params: Promise<{ slug: string }> }

export function generateStaticParams(): { slug: string }[] {
  return getAllGlossarySlugs().map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: PageParams): Promise<Metadata> {
  const { slug } = await params;
  const entry = getGlossaryBySlug(slug);
  if (!entry) return { title: "Term not found — GateTest glossary" };
  const term = entry.term.toLowerCase();
  return contentMetadata({
    title: `${entry.term} — definition | GateTest glossary`,
    description: entry.shortDef.slice(0, 180),
    path: `/glossary/${entry.slug}`,
    ogType: "article",
    keywords: [term, ...(entry.abbreviation ? [entry.abbreviation.toLowerCase()] : []), `what is ${term}`, `${term} definition`, `${term} meaning`],
  });
}

export default async function GlossaryTermPage({ params }: PageParams) {
  const { slug } = await params;
  const entry = getGlossaryBySlug(slug);
  if (!entry) notFound();

  const related = getRelatedGlossary(slug, 4);
  const label = entry.abbreviation ?? entry.term;
  const crumbs = [{ name: "GateTest", path: "/" }, { name: "Glossary", path: "/glossary" }, { name: label }];

  return (
    <main>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(definedTermSchema({ term: entry.term, description: entry.shortDef, path: `/glossary/${entry.slug}`, abbreviation: entry.abbreviation })) }} />
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(faqSchema(entry.faqs)) }} />
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumbSchema(crumbs)) }} />

      <ArticleBreadcrumb sectionLabel="Glossary" sectionHref="/glossary" current={label} />
      <PageHero eyebrow="Glossary" title={entry.term} lede={entry.shortDef} />

      <Section narrow>
        <article className="space-y-5 mb-12">
          {entry.body.map((p, i) => (
            <p key={i} className="text-foreground-secondary leading-relaxed">{p}</p>
          ))}
        </article>

        <div className="rounded-xl border border-accent/20 bg-accent/5 p-6">
          <h2 className="text-sm uppercase tracking-wider text-accent font-semibold mb-3">How GateTest handles it</h2>
          <p className="text-foreground leading-relaxed">{entry.gatetest}</p>
          {entry.modules.length > 0 && (
            <p className="text-foreground-secondary text-sm mt-4">
              Related modules: <ModuleLinkList modules={entry.modules} />
            </p>
          )}
        </div>
      </Section>

      <FaqSection faqs={entry.faqs} />

      <Section narrow>
        <div className="rounded-2xl border border-accent/20 bg-accent/5 p-8 text-center">
          <h2 className="font-display text-2xl font-bold text-foreground mb-3">See {label} on your own repo</h2>
          <p className="text-foreground-secondary mb-6">
            Free preview of findings.<PaidOnly> Pay per scan — per-scan tiers need no subscription. AI auto-fix PR on the Scan + Fix tier.</PaidOnly>
          </p>
          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <ScanCta href="/#pricing" className="btn-cta px-6 py-3 text-sm" label="Run a scan" />
            <Link href="/glossary" className="btn-secondary px-6 py-3 text-sm">Browse the glossary</Link>
          </div>
        </div>

        {related.length > 0 && (
          <div className="mt-12">
            <h2 className="font-display text-2xl font-bold text-foreground mb-6">Related terms</h2>
            <div className="grid sm:grid-cols-2 gap-3">
              {related.map((r) => (
                <Link key={r.slug} href={`/glossary/${r.slug}`} className="card block p-4">
                  <div className="text-foreground font-semibold mb-1">{r.abbreviation ?? r.term}</div>
                  <div className="text-foreground-secondary text-sm leading-snug">
                    {r.shortDef.slice(0, 110)}{r.shortDef.length > 110 ? "…" : ""}
                  </div>
                </Link>
              ))}
            </div>
          </div>
        )}
      </Section>
    </main>
  );
}
