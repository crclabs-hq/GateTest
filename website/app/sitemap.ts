import type { MetadataRoute } from "next";
import { getAllModuleSlugs } from "./components/howitworks/module-slugs";
import { getAllCweSlugs } from "./find/cwe-catalog";
import { getAllRegulationSlugs } from "./regulation/catalog";
import { getAllCountrySlugs } from "./for/countries";
import { getAllGlossarySlugs } from "./glossary/glossary-catalog";
import { getAllUseCaseSlugs } from "./use-cases/use-cases-catalog";
import { getAllBlogSlugs } from "./blog/blog-catalog";
import { SITE_URL } from "./lib/site-url";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { sitemapStaticRoutes } = require("./lib/seo/static-routes.js") as { sitemapStaticRoutes: () => string[] };

type RouteMeta = { changeFrequency: "always" | "weekly" | "monthly" | "yearly"; priority: number };

/** Crawl hints for the fixed pages; anything not named gets the default. */
function routeMeta(route: string): RouteMeta {
  if (route === "/") return { changeFrequency: "weekly", priority: 1 };
  if (route.startsWith("/legal/")) return { changeFrequency: route === "/legal/sub-processors" ? "monthly" : "yearly", priority: 0.3 };
  if (route.startsWith("/compare/")) return { changeFrequency: "monthly", priority: 0.9 };
  if (route.startsWith("/for/")) return { changeFrequency: "monthly", priority: 0.85 };
  const named: Record<string, RouteMeta> = {
    "/modules": { changeFrequency: "weekly", priority: 0.95 },
    "/pricing": { changeFrequency: "monthly", priority: 0.95 },
    "/find": { changeFrequency: "monthly", priority: 0.9 },
    "/compare": { changeFrequency: "monthly", priority: 0.85 },
    "/regulation": { changeFrequency: "monthly", priority: 0.85 },
    "/use-cases": { changeFrequency: "monthly", priority: 0.85 },
    "/precision": { changeFrequency: "weekly", priority: 0.85 },
    "/enterprise": { changeFrequency: "monthly", priority: 0.8 },
    "/github/setup": { changeFrequency: "monthly", priority: 0.8 },
    "/how-it-works": { changeFrequency: "monthly", priority: 0.8 },
    "/glossary": { changeFrequency: "monthly", priority: 0.8 },
    "/for": { changeFrequency: "monthly", priority: 0.8 },
    "/blog": { changeFrequency: "weekly", priority: 0.8 },
    "/changelog": { changeFrequency: "weekly", priority: 0.7 },
    "/status": { changeFrequency: "always", priority: 0.5 },
  };
  return named[route] ?? { changeFrequency: "monthly", priority: 0.7 };
}

export default function sitemap(): MetadataRoute.Sitemap {
  // Must come from the resolver, not a literal: a sitemap that advertises a
  // different host than the pages actually serve on is how you ask Google to
  // index a domain you no longer own.
  const base = SITE_URL;
  const now = new Date();

  // Every fixed-path public page, discovered from the page files (the one
  // definition, lib/seo/static-routes.js): a new page is listed the day it is
  // created, and the pages left out are named there with a reason.
  const staticPages: MetadataRoute.Sitemap = sitemapStaticRoutes().map((route) => ({
    url: route === "/" ? base : `${base}${route}`,
    lastModified: now,
    ...routeMeta(route),
  }));

  const glossaryPages: MetadataRoute.Sitemap = getAllGlossarySlugs().map((slug) => ({
    url: `${base}/glossary/${slug}`,
    lastModified: now,
    changeFrequency: "monthly" as const,
    priority: 0.7,
  }));

  const useCasePages: MetadataRoute.Sitemap = getAllUseCaseSlugs().map((slug) => ({
    url: `${base}/use-cases/${slug}`,
    lastModified: now,
    changeFrequency: "monthly" as const,
    priority: 0.75,
  }));

  const blogPages: MetadataRoute.Sitemap = getAllBlogSlugs().map((slug) => ({
    url: `${base}/blog/${slug}`,
    lastModified: now,
    changeFrequency: "monthly" as const,
    priority: 0.7,
  }));

  // Country-specific landing pages — compliance + stack framed by market.
  const countrySlugs = getAllCountrySlugs();
  const countryPages: MetadataRoute.Sitemap = countrySlugs.map((slug) => ({
    url: `${base}/for/${slug}`,
    lastModified: now,
    changeFrequency: "monthly" as const,
    priority: 0.7,
  }));

  // Programmatic module pages — one entry per module in modules-data.ts.
  // Each is a real piece of indexable content tied to a registered
  // module in src/core/registry.js.
  const moduleSlugs = getAllModuleSlugs();
  const modulePages: MetadataRoute.Sitemap = moduleSlugs.map((slug) => ({
    url: `${base}/modules/${slug}`,
    lastModified: now,
    changeFrequency: "monthly" as const,
    priority: 0.75,
  }));

  // CWE Top 25 pages — 25 entries sourced from MITRE's annual list.
  // Content is original (our descriptions + GateTest module mappings).
  const cweSlugs = getAllCweSlugs();
  const cwePages: MetadataRoute.Sitemap = cweSlugs.map((slug) => ({
    url: `${base}/find/${slug}`,
    lastModified: now,
    changeFrequency: "monthly" as const,
    priority: 0.8,
  }));

  // Regulation pages — compliance regime landing pages.
  // Each is a real piece of indexable content tied to a regulation
  // in regulation/catalog.ts.
  const regulationSlugs = getAllRegulationSlugs();
  const regulationPages: MetadataRoute.Sitemap = regulationSlugs.map((slug) => ({
    url: `${base}/regulation/${slug}`,
    lastModified: now,
    changeFrequency: "monthly" as const,
    priority: 0.7,
  }));

  return [
    ...staticPages,
    ...glossaryPages,
    ...useCasePages,
    ...blogPages,
    ...countryPages,
    ...modulePages,
    ...cwePages,
    ...regulationPages,
  ];
}
