import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";
import { breadcrumbSchema, contentMetadata, jsonLd } from "../lib/seo/schema";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import ScoreForm from "./ScoreForm";

export const metadata = contentMetadata({
  title: "Repository quality score — GateTest",
  description: "Look up the public GateTest quality score and grade for a repository, with the date of its last scan. A repository that has not been scanned says so.",
  path: "/score",
});

export default function ScoreIndexPage() {
  return (
    <main>
      <NonceScript
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Score" }])) }} /* gluecron:allow-static-scan — ld+json built from constant literals; jsonLd() escapes < (website/app/lib/seo/schema.ts:240) */
      />
      <PageHero
        eyebrow="Score"
        title="A repository's public quality score"
        lede="Every public repository GateTest has scanned has a score, a letter grade and the date of its last scan, at one address you can link to or embed as a badge. A private repository&apos;s score is never shown publicly, and a repository that has not been scanned yet says so instead of showing a grade."
      />
      <Section>
        <ScoreForm />
        <p className="mt-6 max-w-[62ch] text-sm text-muted leading-relaxed">
          Scores come from real scans only; a repository with no recorded scan shows no grade.
        </p>
      </Section>
    </main>
  );
}
