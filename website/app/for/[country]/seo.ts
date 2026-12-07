import type { Metadata } from "next";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import type { Country } from "../countries";
import { moduleLabel } from "@/app/lib/module-label";
import { TOTAL_MODULES } from "@/app/lib/module-count";

/**
 * The one definition of a country page's metadata and FAQ. The layout and the
 * page both call these (a second copy of either would drift, Doctrine 4).
 *
 * Canonical is /for/<slug>. There is no hreflang: each page is its own
 * market's content in English, not a translation of another page, so there
 * is no alternate to point at.
 */
export function countryMetadata(data: Country): Metadata {
  const canonical = `/for/${data.slug}`;
  return withDefaultOgImage({
    title: data.metaTitle,
    description: data.metaDescription,
    keywords: [
      `${data.name.toLowerCase()} code scanner`,
      `${data.primaryRegulation.toLowerCase()} scanner`,
      `${data.name.toLowerCase()} security scanning`,
      `${data.name.toLowerCase()} ci/cd gate`,
    ],
    alternates: { canonical },
    openGraph: {
      title: data.metaTitle,
      description: data.metaDescription,
      url: canonical,
      siteName: "GateTest",
      locale: data.ogLocale,
      type: "website",
    },
    twitter: { card: "summary_large_image", title: data.metaTitle, description: data.metaDescription },
  });
}

/** Real questions a buyer in this country asks, answered from the page's own data. */
export function countryFaq(data: Country): { q: string; a: string }[] {
  const mods = data.topThreeModules.map((m) => moduleLabel(m)).join(", ");
  return [
    {
      q: "What does GateTest check?",
      a: `${TOTAL_MODULES} modules across secrets, supply chain, injection, accessibility, performance and AI-written code. A scan runs every module that applies to your repository, and the report names each check it could not run.`,
    },
    {
      q: "Where does GateTest run?",
      a: "As a GitHub App on every push and pull request, from the command line with npx, in a VS Code extension, as an MCP server for AI agents, in GitLab, CircleCI and Bitbucket pipelines, and in the CI workflow of a Merjax repository (the one-click Merjax connect is not open yet).",
    },
    {
      q: `Does GateTest make a ${data.name} team compliant with ${data.primaryRegulation}?`,
      a: `No. GateTest reports code-level findings that relate to ${data.primaryRegulation}. ${data.countryCaveats[0]}`,
    },
    {
      q: `Which GateTest modules matter most for ${data.name}?`,
      a: `${mods} are the three this page leads with. The other modules in the scan still run on the repository; these are the ones most tied to the clauses listed above.`,
    },
    {
      q: "Does GateTest check where my data is stored?",
      a: "No. GateTest reads your repository, not your hosting or data stores. Where data lives, and which transfer or residency rules apply, needs a separate review.",
    },
  ];
}
