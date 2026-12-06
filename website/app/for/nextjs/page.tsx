import type { Metadata } from "next";
import Link from "next/link";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { FREE_SCAN_LABEL } from "@/app/components/ScanCta";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { MarketingPage, Block } from "../../components/marketing/MarketingPage";
import { ModuleGrid, ExampleList } from "../../components/marketing/blocks";

const DESCRIPTION = `Next.js-aware checks from GateTest's ${TOTAL_MODULES}-module engine: App Router conventions, import cycles, TypeScript strict mode, performance budgets, security headers, NEXT_PUBLIC_* exposure, accessibility. AI-powered fixes at the Scan + Fix tier and above.`;

export const metadata: Metadata = withDefaultOgImage({
  title: "Code Quality for Next.js Apps — GateTest",
  description: DESCRIPTION,
  keywords: [
    "Next.js code quality",
    "Next.js testing",
    "Next.js security scanning",
    "App Router validation",
    "Next.js CI/CD",
    "Next.js accessibility",
    "Core Web Vitals scanning",
    "Next.js TypeScript strict mode",
  ],
  alternates: {
    canonical: "/for/nextjs",
  },
  openGraph: {
    title: "Code Quality for Next.js Apps — GateTest",
    description: DESCRIPTION,
    url: "/for/nextjs",
    siteName: "GateTest",
    type: "website",
  },
});

const nextjsModules = [
  {
    name: "typescriptStrictness",
    label: "TypeScript Strict Mode",
    description: "Catches tsconfig regressions — strict: false, noImplicitAny: false, skipLibCheck: true. Flags @ts-ignore abuse and any-type leaks in exported signatures.",
    tag: "Quality",
  },
  {
    name: "importCycle",
    label: "Import Cycle Detection",
    description: "Finds circular imports across App Router pages, layouts, components, and server actions. Uses Tarjan's SCC algorithm — catches the bugs that reproduce randomly based on module-cache order.",
    tag: "Reliability",
  },
  {
    name: "webHeaders",
    label: "Security Headers",
    description: "Reads next.config.js headers() export and your hosting platform's JSON config. Flags CSP unsafe-eval/unsafe-inline, wildcard CORS with credentials, HSTS max-age below 180 days, missing X-Content-Type-Options.",
    tag: "Security",
  },
  {
    name: "deadCode",
    label: "Dead Code / Unused Exports",
    description: "Finds unused exports and orphaned files. Understands Next.js App Router conventions — page.tsx, layout.tsx, route.ts, loading.tsx, error.tsx, robots.ts, sitemap.ts are always live exports.",
    tag: "Quality",
  },
  {
    name: "openapiDrift",
    label: "API Route Drift",
    description: "Cross-references openapi.yaml against your app/api/**/route.ts handlers with exported GET/POST/PUT/DELETE functions. Flags undocumented routes and spec ghost routes.",
    tag: "Quality",
  },
  {
    name: "envVars",
    label: "Env Var Contract",
    description: "Compares .env.example against actual process.env reads in your codebase. Flags NEXT_PUBLIC_* client-bundled keys, undeclared vars, and declared-but-unreferenced secrets.",
    tag: "Security",
  },
  {
    name: "accessibility",
    label: "Accessibility (WCAG 2.2 automated audit — AA + AAA-aligned)",
    description: "Full accessibility audit — missing alt text, ARIA label gaps, keyboard navigation, focus indicators, color contrast, and structured landmark regions.",
    tag: "UX",
  },
  {
    name: "performance",
    label: "Performance Budgets",
    description: "JS and CSS bundle size budgets against your build output, oversized and non-modern images, missing lazy-loading, render-blocking resources, and leaked listeners / intervals — plus a Lighthouse run where a browser is available.",
    tag: "Performance",
  },
  {
    name: "promptSafety",
    label: "AI Safety (for AI-powered apps)",
    description: "Catches NEXT_PUBLIC_* API keys being bundled to the client, missing max_tokens (cost DoS), prompt injection surfaces from user input, deprecated AI models.",
    tag: "Security",
  },
  {
    name: "cookieSecurity",
    label: "Cookie & Session Security",
    description: "Flags httpOnly: false, secure: false, and weak session secrets like 'changeme' or 'keyboard cat' in Next.js session options and API route cookie handlers.",
    tag: "Security",
  },
];

const faqItems = [
  {
    q: "Does GateTest understand Next.js App Router conventions?",
    a: "Yes. GateTest's Dead Code module recognises Next.js App Router reserved exports — page.tsx, layout.tsx, route.ts, loading.tsx, error.tsx, not-found.tsx, robots.ts, sitemap.ts, opengraph-image.tsx — and never flags them as unused, even if nothing explicitly imports them. The OpenAPI Drift module harvests routes from app/api/**/route.ts files with exported HTTP method functions.",
  },
  {
    q: "Does GateTest check my next.config.js for security issues?",
    a: "Yes. The Web Headers module reads next.config.js (including the headers() async function), your hosting platform's JSON config, and _headers files. It flags: CSP with unsafe-eval (blocks arbitrary JS execution) or unsafe-inline (XSS risk), wildcard Access-Control-Allow-Origin combined with credentials: true (CORS credential leakage), HSTS max-age below 180 days (HSTS preload ineligible), and missing X-Content-Type-Options (MIME-sniffing attacks).",
  },
  {
    q: "Can GateTest detect environment variable issues in Next.js apps?",
    a: "Yes. The Env Vars module cross-references your .env.example, hosting-config env declarations, and actual process.env.* reads in source code. For Next.js specifically, it flags NEXT_PUBLIC_* variables — these are bundled into client JavaScript and visible to all users. If you accidentally declare NEXT_PUBLIC_STRIPE_SECRET_KEY, GateTest catches it before it ships.",
  },
  {
    q: "Does GateTest validate TypeScript strictness for Next.js projects?",
    a: "Yes. The TypeScript Strictness module walks your tsconfig.json (including JSONC with comments), tsconfig.app.json, tsconfig.node.json, and any tsconfig.*.json files. It catches: strict: false (error), noImplicitAny: false (error), @ts-nocheck annotations (error), and unreasoned @ts-ignore without an explanation comment (warning). Test tsconfig files are allowed to relax strictness — production configs are not.",
  },
  {
    q: "Does GateTest scan Next.js Server Actions?",
    a: "Server Actions are TypeScript/JavaScript source files — all GateTest source-code modules apply: security patterns, N+1 query detection, SSRF checks, swallowed-error detection, and AI code review. The Agentic module investigates the most suspicious patterns in your action handlers with full AI context.",
  },
  {
    q: "How does GateTest handle deployment checks?",
    a: "GateTest reads your hosting platform's JSON config for security header configuration, env var declarations, and cron job expressions. The Cron Expression module validates crons[].schedule fields in that config — catching impossible cron expressions like '0 0 31 2 *' (Feb 31 — never fires) before they reach production.",
  },
];

const realBugs = [
  {
    bug: "NEXT_PUBLIC_API_SECRET exposed in client bundle", // prompt-safety-ok — demo description
    module: "Env Vars + Prompt Safety",
    severity: "error",
    detail: "Any NEXT_PUBLIC_* variable is bundled into JavaScript sent to every user's browser. GateTest flags this at the CI gate before it reaches production.",
  },
  {
    bug: "import cycle: app/components/Modal → app/lib/auth → app/components/Modal",
    module: "importCycle",
    severity: "error",
    detail: "Circular imports in Next.js cause random 'undefined' values depending on module-cache initialization order. Tarjan's SCC finds every cycle — not just the obvious ones.",
  },
  {
    bug: "Strict-Transport-Security max-age=86400 in next.config.js headers()",
    module: "webHeaders",
    severity: "warning",
    detail: "GateTest reads your next.config.js headers() export and flags HSTS below the 180-day floor (preload-ineligible), CSP unsafe-eval / unsafe-inline, wildcard CORS with credentials, and missing nosniff / X-Frame-Options.",
  },
  {
    bug: "await prisma.user.findMany() inside users.map(async u => ...)",
    module: "nPlusOne",
    severity: "error",
    detail: "N+1 queries in Next.js Server Components and API routes are invisible to linters. GateTest detects database calls inside loop bodies — including .map(), .forEach(), .filter(), and for loops.",
  },
];

export default function NextJsPage() {
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "For", path: "/for" }, { name: "Next.js" }]}
      hero={{
        scene: "start",
        badge: "For Next.js",
        title: "Quality and security checks that read your App Router.",
        lede: `GateTest understands App Router conventions, server actions, next.config.js security headers and NEXT_PUBLIC_* exposure, as part of one ${TOTAL_MODULES}-module gate.`,
        audience: "teams shipping Next.js apps who want the merge blocked when a config, a boundary or a secret goes wrong.",
        secondary: { label: `See all ${TOTAL_MODULES} modules`, href: "/modules" },
        buy: { tier: "full", label: "Buy a Full Scan" },
      }}
      faq={faqItems}
      closing={{ title: "Ship Next.js apps with confidence.", body: `${TOTAL_MODULES} modules with App Router awareness. ${FREE_SCAN_LABEL} on a public repository, no signup.`, secondary: { label: "Also for Node.js", href: "/for/nodejs" } }}
    >
      <Block title="Modules built for Next.js" lede="Each applies to every JS/TS project, and understands Next.js-specific patterns.">
        <ModuleGrid items={nextjsModules.map((m) => ({ name: m.name, label: m.label, note: m.description, tag: m.tag }))} />
      </Block>
      <Block title="Real bug classes in Next.js apps" lede="Illustrative examples of what the modules flag, written for this page.">
        <ExampleList items={realBugs.map((b) => ({ code: b.bug, module: b.module, severity: b.severity, detail: b.detail }))} />
      </Block>
      <Block title="Also for">
        <ul className="mk-chips">
          <li><Link href="/for/typescript">TypeScript</Link></li>
          <li><Link href="/for/nodejs">Node.js</Link></li>
        </ul>
      </Block>
    </MarketingPage>
  );
}
