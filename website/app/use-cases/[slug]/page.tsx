import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  getAllUseCaseSlugs,
  getUseCaseBySlug,
  getRelatedUseCases,
} from "../use-cases-catalog";
import { contentMetadata, articleSchema, jsonLd } from "../../lib/seo/schema";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { MarketingPage, Block } from "../../components/marketing/MarketingPage";
import { CommandVisual, ListVisual } from "../../components/marketing/visuals";

interface PageParams {
  params: Promise<{ slug: string }>;
}

export function generateStaticParams(): { slug: string }[] {
  return getAllUseCaseSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: PageParams): Promise<Metadata> {
  const { slug } = await params;
  const uc = getUseCaseBySlug(slug);
  if (!uc) return { title: "Use case not found — GateTest" };
  return contentMetadata({
    title: `${uc.title} — with GateTest`,
    description: uc.shortDef.slice(0, 180),
    path: `/use-cases/${uc.slug}`,
    ogType: "article",
    keywords: [
      uc.title.toLowerCase(),
      uc.intent.toLowerCase(),
      "gatetest",
      "ci quality gate",
      "block pr security",
    ],
  });
}

export default async function UseCasePage({ params }: PageParams) {
  const { slug } = await params;
  const uc = getUseCaseBySlug(slug);
  if (!uc) notFound();

  const related = getRelatedUseCases(slug, 3);
  const visual = uc.code ? (
    <CommandVisual
      title={uc.code.label}
      lines={uc.code.content.split("\n").map((text) => ({ text }))}
      caption="The config this use case runs on, copied from the page below."
    />
  ) : (
    <ListVisual title="The steps" rows={uc.steps.slice(0, 5).map((s, i) => ({ label: String(i + 1), note: s }))} />
  );

  return (
    <>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(articleSchema({ headline: uc.title, description: uc.shortDef, path: `/use-cases/${uc.slug}` })) }} />
      <MarketingPage
        breadcrumbs={[{ name: "Home", path: "/" }, { name: "Use cases", path: "/use-cases" }, { name: uc.title }]}
        hero={{
          scene: "resources",
          badge: "Use case",
          title: uc.title,
          lede: uc.shortDef,
          audience: <>engineers after one outcome: {uc.intent.charAt(0).toLowerCase() + uc.intent.slice(1)}.</>,
          primary: { label: "Install the GitHub App", href: "/github/setup" },
          secondary: { label: "Run the free scan", href: "/playground" },
          visual,
        }}
        proof={false}
        faq={uc.faqs}
        closing={{
          title: "Put this gate on your repo",
          body: "Install the GitHub App, or run the same command from any CI. The report says what passed, what was found and what could not be checked.",
          primary: { label: "Install the GitHub App", href: "/github/setup" },
          secondary: { label: "More use cases", href: "/use-cases" },
        }}
      >
        <Block title="The problem">
          <div className="mk-prose">{uc.problem.map((p, i) => <p key={i}>{p}</p>)}</div>
        </Block>
        <Block title="How GateTest does it">
          <div className="mk-prose">{uc.solution.map((p, i) => <p key={i}>{p}</p>)}</div>
        </Block>
        <Block title="Steps">
          <ol className="mk-prose" style={{ paddingLeft: "1.3em" }}>
            {uc.steps.map((s, i) => <li key={i} style={{ marginBottom: 12 }}>{s}</li>)}
          </ol>
        </Block>
        {related.length > 0 && (
          <Block title="Related use cases">
            <div className="mk-grid">
              {related.map((r) => (
                <Link key={r.slug} href={`/use-cases/${r.slug}`} className="mk-glass mk-card">
                  <h3>{r.title}</h3>
                  <p>{r.intent}</p>
                </Link>
              ))}
            </div>
          </Block>
        )}
      </MarketingPage>
    </>
  );
}
