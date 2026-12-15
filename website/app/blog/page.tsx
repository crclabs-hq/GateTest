import type { Metadata } from "next";
import Link from "next/link";
import { BLOG_POSTS } from "./blog-catalog";
import { contentMetadata, collectionPageSchema, breadcrumbSchema, jsonLd } from "../lib/seo/schema";
import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";
import { NonceScript } from "@/app/lib/seo/NonceScript";

export const metadata: Metadata = contentMetadata({
  title: "Blog — code quality & application security | GateTest",
  description: "Technical writing from GateTest on deterministic code gates, static-analysis precision, SAST vs DAST vs SCA, and defending repositories against AI slop.",
  path: "/blog",
  keywords: ["code quality blog", "application security blog", "sast", "ai code review"],
});

const TOPIC_CLUSTERS: { href: string; label: string; summary: string }[] = [
  { href: "/precision", label: "Measured rule precision", summary: "Blocking standing comes from judged runs on pinned third-party repositories with published Wilson lower-bound precision evidence." },
  { href: "/modules", label: "Deterministic scan modules", summary: "Inspect every static analysis check across security, supply chain, authentication, configuration, performance, and accessibility." },
  { href: "/no-slop", label: "No-Slop & fake-fix defense", summary: "Catch empty catch blocks, skipped assertions, weakened tests, and placeholder stubs before AI-assisted pull requests merge." },
  { href: "/packs", label: "Zero-egress audit packs", summary: "Run self-contained domain audit suites offline inside private CI runners with verifiable evidence outputs and explicit coverage." },
  { href: "/enterprise", label: "Enterprise & sovereign deployment", summary: "Dedicated on-premises appliance options, commercial agreements, and zero-egress governance for regulated engineering teams." },
  { href: "/wp", label: "WordPress security & health", summary: "Live URL hardening checks, plugin vulnerability inspection, and PHP AST validation built for WordPress teams and agencies." },
];

export default function BlogIndexPage() {
  const items = BLOG_POSTS.map((p) => ({ name: p.title, path: `/blog/${p.slug}` }));

  return (
    <main>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(collectionPageSchema({ name: "GateTest blog", description: "Deep technical writing on code quality and application security.", path: "/blog", items })) }} />
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Blog" }])) }} />

      <div className="section-alt relative z-10 -mb-8">
        <nav aria-label="Breadcrumb" className="mx-auto max-w-7xl px-6 pt-6 flex flex-wrap items-center gap-2 text-sm text-muted">
          <Link href="/" className="hover:text-foreground transition-colors">GateTest</Link>
          <span aria-hidden="true">/</span>
          <span className="text-foreground-secondary">Blog</span>
        </nav>
      </div>

      <PageHero
        eyebrow="Blog"
        title="The GateTest blog"
        lede="Deep technical writing on shipping safe software when AI writes most of it."
        actions={<Link href="/glossary" className="btn-secondary px-5 py-2.5 text-sm">Glossary &rarr;</Link>}
      />

      <Section narrow>
        <div className="space-y-5">
          {BLOG_POSTS.map((p) => (
            <Link key={p.slug} href={`/blog/${p.slug}`} className="card block p-6">
              <div className="flex flex-wrap items-center gap-3 text-xs text-muted mb-3">
                <time dateTime={p.datePublished}>{new Date(p.datePublished).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" })}</time>
                <span aria-hidden="true">·</span>
                <span>{p.readTime}</span>
              </div>
              <h2 className="font-display text-xl font-bold text-foreground mb-2 leading-snug">{p.title}</h2>
              <p className="text-foreground-secondary text-sm leading-relaxed">{p.description.slice(0, 170)}…</p>
            </Link>
          ))}
        </div>

        <section className="mt-14 pt-10 border-t border-border" aria-labelledby="editorial-focus">
          <h2 id="editorial-focus" className="font-display text-2xl font-bold text-foreground mb-3">
            Engineering research &amp; verification architecture
          </h2>
          <p className="text-foreground-secondary text-sm leading-relaxed mb-6">
            Every engineering guide we publish draws directly from deterministic AST and control-flow analysis measured on pinned third-party repositories. We focus on practical CI gate engineering: separating blocking findings backed by published Wilson lower-bound precision from advisory signals, enforcing three-state honesty so unparsed or skipped files always report NOT CHECKED instead of PASSED, verifying signed offline reports, and stopping test-weakening fake fixes before merge. Explore the live verification surfaces behind each research theme below.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            {TOPIC_CLUSTERS.map((topic) => (
              <Link key={topic.href} href={topic.href} className="card block p-5 min-h-11">
                <h3 className="font-semibold text-foreground text-sm mb-1.5">{topic.label} &rarr;</h3>
                <p className="text-xs text-muted leading-relaxed">{topic.summary}</p>
              </Link>
            ))}
          </div>
        </section>
      </Section>
    </main>
  );
}
