import type { Metadata } from "next";
import Link from "next/link";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { FREE_SCAN_LABEL } from "@/app/components/ScanCta";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { MarketingPage, Block } from "../../components/marketing/MarketingPage";
import { ModuleGrid, ExampleList } from "../../components/marketing/blocks";

export const metadata: Metadata = withDefaultOgImage({
  title: "TypeScript Code Quality & Strict Mode Enforcement — GateTest",
  description:
    "GateTest enforces TypeScript strict mode, catches @ts-ignore abuse, detects any-type leaks, and flags tsconfig regressions before they reach production. AI auto-fix at the Scan + Fix tier and above.",
  keywords: [
    "TypeScript code quality",
    "TypeScript strict mode enforcement",
    "tsconfig scanning",
    "@ts-ignore detection",
    "TypeScript any type",
    "TypeScript CI gate",
    "TypeScript import cycles",
    "TypeScript security",
  ],
  alternates: {
    canonical: "/for/typescript",
  },
  openGraph: {
    title: "TypeScript Code Quality & Strict Mode Enforcement — GateTest",
    description:
      "GateTest enforces TypeScript strict mode, catches @ts-ignore abuse, detects any-type leaks, and flags tsconfig regressions before they reach production.",
    url: "/for/typescript",
    siteName: "GateTest",
    type: "website",
  },
});

const faqItems = [
  {
    q: "How does GateTest enforce TypeScript strict mode?",
    a: "GateTest's TypeScript Strictness module walks every tsconfig.json in your project (including JSONC with // comments, tsconfig.app.json, tsconfig.node.json). It flags strict: false (error — disables all strict checks at once), noImplicitAny: false (error — allows untyped code), skipLibCheck: true (warning — hides type errors in dependencies), strictNullChecks: false (warning — allows null/undefined anywhere), and strictFunctionTypes: false (warning — breaks function parameter type safety).",
  },
  {
    q: "Can GateTest detect @ts-ignore abuse?",
    a: "Yes. The TypeScript Strictness module flags @ts-nocheck at the file level (error — suppresses all type checking in that file) and @ts-ignore / @ts-expect-error annotations that have no explanatory comment on the same line (warning — a reason-less suppress is a ticking time bomb). Test files (*.test.ts, *.spec.ts) and declaration files (*.d.ts) are exempt — these legitimately need type flexibility.",
  },
  {
    q: "Does GateTest find unused TypeScript exports?",
    a: "Yes. The Dead Code module detects exported symbols that nothing in the codebase imports, files that nothing imports, and commented-out code blocks of 10+ lines. It understands Next.js App Router conventions so page.tsx, layout.tsx, and route.ts exports are never false-positively flagged.",
  },
  {
    q: "How does GateTest detect circular imports in TypeScript projects?",
    a: "The Import Cycle module builds a dependency graph from your .ts and .tsx files — resolving relative specifiers through extension fallback and ./x/index.ts lookup. It uses Tarjan's strongly-connected-component algorithm to find every cycle of 2+ files. Type-only imports (import type, export type) are correctly excluded — they're erased at build time and can't cause runtime TDZ errors.",
  },
  {
    q: "Does GateTest catch async/await mistakes in TypeScript?",
    a: "Several modules cover this. Async Iteration catches .forEach(async ...) (warning — forEach doesn't await), .filter(async ...) (error — Promise is always truthy, predicate is meaningless), .reduce(async ...) (error — accumulator becomes a Promise chain), and .map(async ...) not wrapped in Promise.all (warning — unwrapped Promise array). Error Swallow catches fire-and-forget .save()/.send()/.commit() calls without await or .catch().",
  },
  {
    q: "Does GateTest detect money/float precision bugs in TypeScript?",
    a: "Yes. The Money Float module flags money-named variables (price, total, amount, tax, fee, subtotal, balance, and currency codes usd/eur/gbp/etc.) assigned from parseFloat() or Number() — both are IEEE-754 floating-point and will accumulate rounding errors in financial calculations. Safe if your file imports decimal.js, big.js, bignumber.js, or dinero.js.",
  },
];

const tsModules = [
  {
    name: "typescriptStrictness",
    checks: ["strict: false in tsconfig", "noImplicitAny: false", "@ts-nocheck (file-wide suppress)", "Unreasoned @ts-ignore", "Exported signatures with : any", "as any casts in source"],
  },
  {
    name: "importCycle",
    checks: ["Circular import chains (Tarjan SCC)", "Type-only imports correctly excluded", "Extension fallback resolution", "index.ts re-export cycles"],
  },
  {
    name: "deadCode",
    checks: ["Unused exported functions/classes", "Orphaned files (nothing imports)", "10+ line commented-out blocks", "Next.js App Router convention-aware"],
  },
  {
    name: "asyncIteration",
    checks: [".forEach(async ...) — swallowed promises", ".filter/.some/.every(async ...) — always truthy", ".reduce(async ...) — silent serialization", ".map(async ...) without Promise.all"],
  },
  {
    name: "errorSwallow",
    checks: ["Empty catch {} blocks", "catch blocks that only console.log", ".catch(() => {}) / .catch(noop)", "Fire-and-forget .save()/.send()/.commit()"],
  },
  {
    name: "moneyFloat",
    checks: ["parseFloat() on money-named variables", "Number() on price/total/amount", ".toFixed(0) / .toFixed(1) on money vars", "Safe if decimal.js / big.js imported"],
  },
];

const caughtExamples = [
  {
    code: '// tsconfig.json\n{ "compilerOptions": { "strict": false } }',
    module: "typescriptStrictness",
    severity: "error",
    fix: "Remove strict: false to re-enable all strict type checks",
  },
  {
    code: 'const cost = parseFloat(req.body.amount);\nthis.subtotal = parseFloat(rawAmount);', // money-float-ok — demo description
    module: "moneyFloat",
    severity: "error",
    fix: "Use Decimal or Big for financial calculations — IEEE-754 float loses cents at scale",
  },
  {
    code: 'users.forEach(async (user) => {\n  await sendEmail(user.email);\n});',
    module: "asyncIteration",
    severity: "warning",
    fix: "await Promise.all(users.map(async (user) => sendEmail(user.email)))",
  },
  {
    code: '// @ts-ignore\nconst result = dangerousFunction();',
    module: "typescriptStrictness",
    severity: "warning",
    fix: "Add explanation: // @ts-ignore: dangerousFunction is untyped — fix in #1234",
  },
];

export default function TypeScriptPage() {
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "For", path: "/for" }, { name: "TypeScript" }]}
      hero={{
        scene: "security",
        badge: "For TypeScript",
        title: "Keep TypeScript honest after the deadline passes.",
        lede: "Strict mode erodes one type suppression at a time. GateTest blocks tsconfig regressions, reason-less suppressions, any-type leaks, circular imports and async anti-patterns at the pull request.",
        audience: "TypeScript teams who want the type system to stay a guarantee instead of a decoration.",
        secondary: { label: `See all ${TOTAL_MODULES} modules`, href: "/modules" },
        buy: { tier: "full", label: "Buy a Full Scan" },
      }}
      faq={faqItems}
      closing={{ title: "Keep TypeScript strict.", body: `${FREE_SCAN_LABEL} on a public repository, no signup.`, secondary: { label: "Also for Next.js", href: "/for/nextjs" } }}
    >
      <Block title="The strictness erosion problem">
        <div className="mk-prose">
          <p>TypeScript strict mode catches a whole class of runtime errors at compile time, and it is easy to erode. One pull request adds a suppression to unblock a merge, another sets skipLibCheck to silence a noisy dependency, a third disables strictNullChecks to hit a deadline. Months later the type system is decorative.</p>
          <p>GateTest turns every tsconfig regression into a gate failure and surfaces each reason-less suppression on the diff.</p>
        </div>
      </Block>
      <Block title="TypeScript-specific modules">
        <ModuleGrid items={tsModules.map((m) => ({ name: m.name, bullets: m.checks }))} />
      </Block>
      <Block title="What GateTest catches in TypeScript" lede="Illustrative examples written for this page.">
        <ExampleList items={caughtExamples.map((c) => ({ code: c.code, module: c.module, severity: c.severity, detail: <>Fix: {c.fix}</> }))} />
      </Block>
      <Block title="Also for">
        <ul className="mk-chips">
          <li><Link href="/for/nextjs">Next.js</Link></li>
          <li><Link href="/for/nodejs">Node.js</Link></li>
        </ul>
      </Block>
    </MarketingPage>
  );
}
