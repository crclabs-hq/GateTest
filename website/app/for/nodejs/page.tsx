import type { Metadata } from "next";
import Link from "next/link";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { FREE_SCAN_LABEL } from "@/app/components/ScanCta";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { MarketingPage, Block } from "../../components/marketing/MarketingPage";
import { ModuleGrid, ExampleList } from "../../components/marketing/blocks";

const DESCRIPTION =
  "Security headers, SQL injection detection, N+1 queries, resource leaks, SSRF vulnerabilities, ReDoS patterns, race conditions — GateTest has modules for these Node.js failure modes.";

export const metadata: Metadata = withDefaultOgImage({
  title: "Node.js Security & Quality Scanning — GateTest",
  description: DESCRIPTION,
  keywords: [
    "Node.js security scanning",
    "Node.js code quality",
    "Node.js SSRF detection",
    "Node.js N+1 queries",
    "Express.js security",
    "Node.js race conditions",
    "Node.js resource leaks",
    "Node.js CI gate",
  ],
  alternates: {
    canonical: "/for/nodejs",
  },
  openGraph: {
    title: "Node.js Security & Quality Scanning — GateTest",
    description: DESCRIPTION,
    url: "/for/nodejs",
    siteName: "GateTest",
    type: "website",
  },
});

const faqItems = [
  {
    q: "What Node.js security issues does GateTest find?",
    a: "GateTest has modules for these Node.js classes, several of which appear in the OWASP Top 10: SSRF (tracking user-controlled input from req.body to fetch()), SQL injection patterns, ReDoS (catastrophic regex that can halt your event loop), TLS validation bypass (disabled certificate verification in TLS options or environment overrides), cookie security misconfigs (httpOnly: false, secure: false, weak secrets), hardcoded localhost URLs that leak to production, PII in logs (console.log(user), logger.info(req.body)), and more.",
  },
  {
    q: "Does GateTest detect N+1 query problems in Node.js ORMs?",
    a: "Yes. The N+1 Queries module covers Prisma, Sequelize, TypeORM, Mongoose, Knex, Drizzle, node-postgres, mysql, and generic db/orm/repo shapes. It finds database calls inside loop bodies — for loops, while loops, .map(), .forEach(), .filter(), .reduce(). It recognises await Promise.all(arr.map(async () => await db.query(...))) as the batched fix pattern and records it as info rather than error.",
  },
  {
    q: "Does GateTest detect resource leaks in Node.js?",
    a: "Yes. The Resource Leak module catches: unclosed fs.createReadStream / createWriteStream (error), fs.open / fs.promises.open file handles that are never closed (warning), WebSocket / EventSource / net.createConnection objects that are never closed (warning), and setInterval calls where the return value is discarded (error — no way to call clearInterval). It recognises stream.pipeline() and stream.finished() as proper cleanup patterns.",
  },
  {
    q: "How does GateTest catch SSRF in Node.js apps?",
    a: "The SSRF module tracks taint from request sources (req.body, req.query, req.params, req.headers) to HTTP client calls (fetch, axios, got, http.request, https.request, needle, superagent, undici, ky). If user input flows to a URL without an intermediate validator (validateUrl(), isValidUrl(), allowedHosts.includes(), new URL(x).hostname check), GateTest flags it as an error. It also flags hardcoded cloud-metadata endpoints (AWS 169.254.169.254, GCP metadata.google.internal).",
  },
  {
    q: "Does GateTest detect race conditions in Node.js?",
    a: "Yes. The Race Condition module catches TOCTOU (check-then-act) patterns: fs.exists()/fs.stat()/fs.access() followed within 15 lines by a destructive fs operation (unlink/rm/rename/chmod/copyFile/truncate) on the same path. For databases, it catches Prisma/Sequelize/Mongoose/TypeORM findFirst/findOne followed by create/update/upsert on the same model without a visible $transaction, ON CONFLICT, or upsert guard — the get-or-create lost-update bug.",
  },
  {
    q: "Does GateTest find ReDoS vulnerabilities in Node.js?",
    a: "Yes. The ReDoS module extracts regex patterns from literal form (/pattern/), new RegExp('...') constructors, and checks for three catastrophic backtracking shapes: nested quantifiers ((a+)+, (.*)*), alternation with overlapping branches inside quantified groups ((a|a)*), and greedy .* sequences in unanchored patterns. It also catches user-controlled regex construction (new RegExp(req.body.pattern)) — a CWE-1333 injection vector.",
  },
];

const nodeModules = [
  {
    name: "ssrf",
    label: "SSRF / URL Validation",
    severity: "error or warning",
    what: "Tracks req.body/query/params → fetch/axios/got. Flags tainted URLs, metadata endpoints (AWS 169.x.x.x, GCP), suspicious webhook vars without validation.",
  },
  {
    name: "nPlusOne",
    label: "N+1 Query Detector",
    severity: "error or warning",
    what: "Database calls inside loops across Prisma, Sequelize, TypeORM, Mongoose, Knex, Drizzle, node-pg. Understands Promise.all(arr.map(async...)) as a fix.",
  },
  {
    name: "raceCondition",
    label: "Race Condition / TOCTOU",
    severity: "error or warning",
    what: "fs.exists → fs.unlink on the same path. ORM findOne → create without $transaction or ON CONFLICT guard. The get-or-create lost-update bug.",
  },
  {
    name: "resourceLeak",
    label: "Resource Leak Detector",
    severity: "error or warning",
    what: "Unclosed streams, file handles, WebSockets, net.createServer. setInterval with discarded return value. Recognises stream.pipeline() as safe cleanup.",
  },
  {
    name: "redos",
    label: "ReDoS / Catastrophic Regex",
    severity: "error or warning",
    what: "Nested quantifiers (a+)+, overlapping alternation (a|a)*, greedy .* in unanchored patterns. User-controlled RegExp construction (CWE-1333).",
  },
  {
    name: "retryHygiene",
    label: "Retry Hygiene",
    severity: "error or warning",
    what: "while(true) with fetch and no break/max-attempts (unbounded). Constant sleep with no exponential multiplier (no backoff). No randomised jitter on the sleep. Retry-on-4xx without bail.",
  },
  {
    name: "tlsSecurity",
    label: "TLS Bypass Detection",
    severity: "error or warning",
    what: "rejectUnauthorized: false in https.Agent. NODE_TLS_REJECT_UNAUTHORIZED=0 (global nuclear disable). strictSSL: false. insecure: true.",
  },
  {
    name: "cookieSecurity",
    label: "Cookie / Session Security",
    severity: "error or warning",
    what: "httpOnly:false (XSS readable), secure:false (rides over HTTP), weak session secret. Express-session, cookie-parser, next/headers.", // cookie-ok — demo description
  },
  {
    name: "hardcodedUrl",
    label: "Hardcoded URL / Localhost Leak",
    severity: "error or warning",
    what: "localhost / 127.0.0.1 / 0.0.0.0, RFC1918 ranges, .internal/.local/.corp TLDs, staging subdomains in production source code.", // hardcoded-url-ok — demo description
  },
  {
    name: "sqlMigrations",
    label: "SQL Migration Safety",
    severity: "error or warning",
    what: "DROP COLUMN/TABLE, ADD COLUMN NOT NULL without default, SET NOT NULL, CREATE/DROP INDEX without CONCURRENTLY, ALTER TYPE rewrites, TRUNCATE.",
  },
];

const invisibleBugs = [
  {
    title: "SSRF: user input flowing to fetch",
    code: "const url = req.query.webhook;\nfetch(url); // ← SSRF: user controls the target",
    module: "ssrf",
  },
  {
    title: "N+1 looks like normal async code",
    code: "const users = await db.user.findMany();\nfor (const u of users) {\n  // 1 query per user:\n  u.orders = await db.order.findMany({where: {userId: u.id}});\n}",
    module: "nPlusOne",
  },
  {
    title: "Resource leaks are silent",
    code: "// handle never used:\nsetInterval(syncData, 30_000);\n// nothing calls clearInterval",
    module: "resourceLeak",
  },
];

export default function NodeJsPage() {
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "For", path: "/for" }, { name: "Node.js" }]}
      hero={{
        badge: "For Node.js",
        title: "Catch the Node.js bugs that survive code review.",
        lede: "Request-to-fetch SSRF, N+1 queries hidden in async loops, race conditions, resource leaks and ReDoS that can halt the event loop. Each has a dedicated detector.",
        audience: "backend teams running Node.js services who want these failure modes blocked at the pull request.",
        secondary: { label: `See all ${TOTAL_MODULES} modules`, href: "/modules" },
        buy: { tier: "full", label: "Buy a Full Scan" },
      }}
      faq={faqItems}
      closing={{ title: "Find the bugs that survive code review.", body: `${FREE_SCAN_LABEL} on a public repository, no signup.`, secondary: { label: "Also for TypeScript", href: "/for/typescript" } }}
    >
      <Block title="Node.js-specific modules">
        <ModuleGrid items={nodeModules.map((m) => ({ name: m.name, label: m.label, note: m.what, tag: m.severity }))} />
      </Block>
      <Block title="Why these bugs survive code review" lede="Patterns that depend on control and data flow rather than syntax alone.">
        <ExampleList items={invisibleBugs.map((b) => ({ title: b.title, code: b.code, module: b.module }))} />
      </Block>
      <Block title="Also for">
        <ul className="mk-chips">
          <li><Link href="/for/typescript">TypeScript</Link></li>
          <li><Link href="/for/nextjs">Next.js</Link></li>
        </ul>
      </Block>
    </MarketingPage>
  );
}
