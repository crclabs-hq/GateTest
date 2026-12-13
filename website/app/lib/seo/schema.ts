/**
 * Shared SEO schema + metadata builders.
 *
 * Until now every page hand-rolled its JSON-LD (FAQPage, BreadcrumbList,
 * SoftwareApplication, …). These helpers centralise the shapes so the new
 * content hubs (glossary / use-cases / blog) stay consistent and so the
 * structured data we emit is valid schema.org by construction.
 *
 * Nothing here renders — the builders return plain objects. Page components
 * stringify them into <script type="application/ld+json"> tags exactly the
 * way the existing find/[slug] and compare/* pages do. A matching
 * `contentMetadata()` helper produces the Next.js `Metadata` object (canonical
 * + Open Graph + Twitter) so detail pages don't drift on those tags either.
 */

import type { Metadata } from "next";
import { TOTAL_MODULES } from "../module-count";
import { SITE_URL } from "../site-url";
import { distribution, SOURCE_REPO_URL } from "../distribution";

export const SITE = {
  baseUrl: SITE_URL,
  name: "GateTest",
  twitter: "@gatetest",
  ogImage: `${SITE_URL}/opengraph-image`,
  locale: "en_US",
} as const;

/** Absolute URL for a site-relative path. */
function absUrl(path: string): string {
  if (path.startsWith("http")) return path;
  return `${SITE.baseUrl}${path.startsWith("/") ? "" : "/"}${path}`;
}

// ─────────────────────────────────────────────────────────────────────────
// JSON-LD schema builders
// ─────────────────────────────────────────────────────────────────────────

interface FaqItem {
  q: string;
  a: string;
}

/** schema.org FAQPage — feeds Google's "People also ask" / rich results. */
export function faqSchema(items: FaqItem[]) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: { "@type": "Answer", text: f.a },
    })),
  };
}

interface Crumb {
  name: string;
  /** Site-relative path, e.g. "/glossary". Omit for the current (last) crumb. */
  path?: string;
}

/** schema.org BreadcrumbList — mirrors the visible breadcrumb trail. */
export function breadcrumbSchema(crumbs: Crumb[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((c, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: c.name,
      ...(c.path ? { item: absUrl(c.path) } : {}),
    })),
  };
}

/** schema.org DefinedTerm — the right type for glossary / definitional pages. */
export function definedTermSchema(opts: {
  term: string;
  description: string;
  path: string;
  abbreviation?: string;
}) {
  return {
    "@context": "https://schema.org",
    "@type": "DefinedTerm",
    name: opts.term,
    ...(opts.abbreviation ? { alternateName: opts.abbreviation } : {}),
    description: opts.description,
    url: absUrl(opts.path),
    inDefinedTermSet: {
      "@type": "DefinedTermSet",
      name: "GateTest Software Quality & Security Glossary",
      url: absUrl("/glossary"),
    },
  };
}

/** schema.org BlogPosting — for /blog/[slug]. */
export function blogPostingSchema(opts: {
  headline: string;
  description: string;
  path: string;
  datePublished: string;
  dateModified?: string;
}) {
  return {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: opts.headline,
    description: opts.description,
    datePublished: opts.datePublished,
    dateModified: opts.dateModified ?? opts.datePublished,
    author: { "@type": "Organization", name: SITE.name, url: SITE.baseUrl },
    publisher: {
      "@type": "Organization",
      name: SITE.name,
      url: SITE.baseUrl,
      logo: { "@type": "ImageObject", url: absUrl("/icon.svg") },
    },
    mainEntityOfPage: { "@type": "WebPage", "@id": absUrl(opts.path) },
    url: absUrl(opts.path),
  };
}

/** schema.org TechArticle — for use-case / how-to style pages. */
export function articleSchema(opts: {
  headline: string;
  description: string;
  path: string;
}) {
  return {
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: opts.headline,
    description: opts.description,
    author: { "@type": "Organization", name: SITE.name },
    publisher: { "@type": "Organization", name: SITE.name, url: SITE.baseUrl },
    mainEntityOfPage: absUrl(opts.path),
  };
}

/** schema.org Organization — the publishing entity behind every page. */
export function organizationSchema() {
  return {
    "@context": "https://schema.org",
    "@type": "Organization",
    name: SITE.name,
    url: SITE.baseUrl,
    logo: absUrl("/icon.svg"),
    description:
      `GateTest is an AI-powered code quality and security gate. ${TOTAL_MODULES} modules scan your codebase for security, supply-chain, accessibility, and reliability issues, then open auto-fix pull requests. Pay per scan — subscriptions optional.`,
    parentOrganization: {
      "@type": "Organization",
      "@id": "https://kovarn.dev/#organization",
      name: "Kovarn",
      url: "https://kovarn.dev/",
    },
    // The source repository is a 404 to crawlers while it is private.
    ...(distribution.actionPublic ? { sameAs: [SOURCE_REPO_URL] } : {}),
  };
}

/** schema.org WebSite + SearchAction — enables sitelinks search box. */
export function webSiteSchema() {
  return {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: SITE.name,
    url: SITE.baseUrl,
    potentialAction: {
      "@type": "SearchAction",
      target: {
        "@type": "EntryPoint",
        urlTemplate: `${SITE.baseUrl}/modules?q={search_term_string}`,
      },
      "query-input": "required name=search_term_string",
    },
  };
}

/** schema.org CollectionPage — for hub index pages listing their children. */
export function collectionPageSchema(opts: {
  name: string;
  description: string;
  path: string;
  items: { name: string; path: string }[];
}) {
  return {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: opts.name,
    description: opts.description,
    url: absUrl(opts.path),
    hasPart: opts.items.map((it) => ({
      "@type": "WebPage",
      name: it.name,
      url: absUrl(it.path),
    })),
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Metadata helper
// ─────────────────────────────────────────────────────────────────────────

/**
 * Build a Next.js Metadata object for a content page. Centralises canonical +
 * Open Graph + Twitter so detail pages stop hand-copying those blocks.
 */
export function contentMetadata(opts: {
  title: string;
  description: string;
  path: string;
  ogType?: "website" | "article";
  keywords?: string[];
  image?: string;
  noindex?: boolean;
  locale?: string;
}): Metadata {
  const canonical = absUrl(opts.path);
  const image = opts.image ?? SITE.ogImage;
  return {
    title: opts.title,
    description: opts.description,
    ...(opts.keywords ? { keywords: opts.keywords } : {}),
    alternates: { canonical },
    ...(opts.noindex ? { robots: { index: false, follow: true } } : {}),
    openGraph: {
      title: opts.title,
      description: opts.description,
      url: canonical,
      siteName: SITE.name,
      type: opts.ogType ?? "website",
      locale: opts.locale ?? SITE.locale,
      images: [{ url: image }],
    },
    twitter: {
      card: "summary_large_image",
      title: opts.title,
      description: opts.description,
      images: [image],
    },
  };
}

/** Convenience: serialise a schema object for a <script> tag, &lt;-safe. */
export function jsonLd(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, "\\u003c");
}

/** Canonical URL for a site path, on the configured origin. */
export function canonicalUrl(path: string): string {
  return absUrl(path);
}

/**
 * Give a hand-written Metadata object the site's default share image.
 * A page that sets its own `openGraph` / `twitter` replaces the parent's
 * wholesale, which silently drops the card image; this puts the one default
 * back (SITE.ogImage) unless the page chose an image of its own.
 */
export function withDefaultOgImage(meta: Metadata): Metadata {
  const og = meta.openGraph ?? {};
  const hasOgImage = Array.isArray(og.images) ? og.images.length > 0 : Boolean(og.images);
  const tw = meta.twitter;
  const hasTwImage = tw ? (Array.isArray(tw.images) ? tw.images.length > 0 : Boolean(tw.images)) : true;
  return {
    ...meta,
    openGraph: hasOgImage ? meta.openGraph : { ...og, images: [{ url: SITE.ogImage }] },
    ...(tw && !hasTwImage ? { twitter: { ...tw, images: [SITE.ogImage] } } : {}),
  };
}
