import type { Metadata } from "next";
import Link from "next/link";
import catalog from "@/app/data/pack-catalog.json";
import specimens from "@/app/data/pack-specimens.json";
import PackChooser, { type ChooserPack, type Specimen } from "./PackChooser";
import { Mark } from "./PackPlate";
import { siteUrl, SUPPORT_EMAIL } from "@/app/lib/site-url";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { breadcrumbSchema, collectionPageSchema, faqSchema, jsonLd, withDefaultOgImage } from "@/app/lib/seo/schema";
import { suiteOfPack, maPack, sku, priceLine, usd } from "@/app/lib/product-catalog.ts";

/** What a pack costs and how it is sold, from the one catalog (lib/product-catalog.ts). */
function offerFor(packId: string): ChooserPack["offer"] {
  const suite = suiteOfPack(packId);
  if (suite) {
    if (suite.sale === "checkout" && suite.checkoutTier) {
      const line = `Part of the ${suite.name} suite: one monthly price covers every pack in it.`;
      return { price: priceLine(suite), line, cta: "Subscribe", subject: `${suite.name} suite`, checkoutTier: suite.checkoutTier };
    }
    if (suite.sale === "checkout") {
      return { price: priceLine(suite), line: `Part of the ${suite.name} suite: one monthly price covers every pack in it.`, cta: "Add in your account", subject: suite.name, href: "/account" };
    }
    const line = `Part of the ${suite.name} suite: one monthly price covers every pack in it. Not on sale yet.`;
    return { price: priceLine(suite), line, cta: "Join the list", subject: `${suite.name} suite waitlist` };
  }
  const ma = maPack(packId);
  if (!ma) return undefined;
  const line = `Per engagement, quoted. Both M&A packs together are ${usd(sku("ma-bundle").priceCents)}.`;
  if (ma.sale === "checkout") return { price: usd(ma.priceCents), line, cta: "Add in your account", subject: ma.name, href: "/account" };
  return { price: usd(ma.priceCents), line, cta: "Talk to us", subject: ma.name };
}

export const metadata: Metadata = withDefaultOgImage({
  alternates: { canonical: siteUrl("/packs") },
  title: "GateTest Audit Packs",
  description:
    "Pick the audit you are being asked for. Each pack lists what it reads, the reports it writes and real runs on public repositories, and runs offline inside your own infrastructure.",
  openGraph: {
    title: "GateTest Audit Packs",
    description: "Audit packs for the situations teams get asked about, with real measured runs.",
    url: "/packs",
  },
});

const WRAP = "mx-auto min-w-0 w-[min(1240px,calc(100%-32px))]";
const SEC_H2 = "m-0 bg-[image:var(--g-text)] bg-clip-text pb-[.06em] text-[clamp(32px,3.6vw,52px)] font-semibold leading-[1.05] tracking-tighter text-balance text-transparent";

const runs = specimens.specimens as Record<string, Specimen[]>;
// Only packs with a measured run are shown; a number is never typed by hand.
const packs: ChooserPack[] = catalog.packs
  .map((p) => ({ ...p, specimens: runs[p.id] ?? [], offer: offerFor(p.id) }))
  .filter((p) => p.specimens.length > 0);
const measuredAt = new Date(specimens.measuredAt).toUTCString().slice(5, 16);

const ANSWERS: [string, string, string][] = [
  ["PASSED", "Passed", "Every check ran and nothing was found."],
  ["BLOCKED", "Blocked", "A proven problem that should stop the release."],
  ["ADVISORY", "Advisory", "Worth a look. It never blocks a release on its own."],
  ["NOT CHECKED", "Not checked", "Something could not be read, and the report names it."],
];

const PACKS_FAQ = [
  { q: "Do audit packs run completely offline with zero source-code egress?", a: "Yes. Every GateTest audit pack executes deterministically on your own workstation, self-hosted CI runner, or air-gapped network with --offline enabled. No source files, manifests, or findings leave your perimeter." },
  { q: "How are audit pack reports cryptographically verified?", a: "Set GATETEST_REPORT_SIGNING_KEY and every JSON report is signed with HMAC-SHA256 over its run provenance, policy hash, skipped-file list, and findings digest. Reviewers confirm integrity offline using gatetest verify-report." },
  { q: "Why does GateTest only list packs with measured runs on public repositories?", a: "Blocking standing is earned on real third-party code, never synthetic templates. Every pack displayed on this page carries measured specimen runs and publishes PASSED, BLOCKED, ADVISORY, and NOT CHECKED explicitly." },
  { q: "What happens if a repository contains files a pack cannot parse?", a: "Unreadable or unsupported files are recorded verbatim as NOT CHECKED in both the terminal output and the signed provenance block. A GateTest pack never returns or signs PASSED over skipped code." },
  { q: "How are suite packs and M&A due-diligence packs licensed?", a: "Recurring suites cover every included pack under one monthly subscription in your account, while M&A technical due-diligence packs are quoted per engagement. All packs are proprietary commercial software." },
];

export default function PacksPage() {
  const packsSchema = [
    breadcrumbSchema([{ name: "Home", path: "/" }, { name: "Audit Packs" }]),
    collectionPageSchema({ name: "GateTest Audit Packs", description: "Offline proprietary audit packs with measured runs on public repositories, deterministic AST analysis, and signed verification reports.", path: "/packs", items: packs.map((p) => ({ name: p.name, path: `/packs#${p.id}` })) }),
    faqSchema(PACKS_FAQ),
  ];
  return (
    <main className="bg-[var(--ground)] text-[var(--ink)]">
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(packsSchema) }} /* gluecron:allow-static-scan — ld+json built from constant page data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: host pragma namespace */ />
      <section aria-labelledby="packs-h1" className="relative overflow-hidden bg-[var(--ground)] max-[900px]:pt-3 max-[900px]:pb-2 min-[901px]:-mt-[84px] min-[901px]:min-h-[760px]">
        <picture>
          <source media="(max-width: 900px)" srcSet="/images/packs/lens-tray-sq-900.webp" />
          <img
            src="/images/packs/lens-tray-2400.webp"
            srcSet="/images/packs/lens-tray-1200.webp 1200w, /images/packs/lens-tray-2400.webp 2400w"
            sizes="74vw"
            alt="Six etched glass lenses on a chrome tray, one lifted on a beam of light"
            fetchPriority="high"
            className="aspect-square w-full object-cover max-[900px]:relative min-[901px]:absolute min-[901px]:right-0 min-[901px]:top-0 min-[901px]:aspect-auto min-[901px]:h-full min-[901px]:w-[74%] min-[901px]:object-[70%_50%]"
          />
        </picture>
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 max-[900px]:bg-[linear-gradient(0deg,var(--ground)_0,var(--ground)_38%,transparent_62%)] min-[901px]:bg-[linear-gradient(0deg,var(--ground)_0,transparent_34%),linear-gradient(90deg,var(--ground)_22%,color-mix(in_srgb,var(--ground)_55%,transparent)_40%,transparent_58%)]" />
        <div className={`relative z-[2] ${WRAP} max-[900px]:-mt-[170px] min-[901px]:pb-[150px] min-[901px]:pt-[220px]`}>
          <h1 id="packs-h1" className="m-0 max-w-[7.4ch] bg-[image:var(--g-text)] bg-clip-text pb-[.06em] text-[46px] font-semibold leading-[.98] tracking-[-.035em] text-balance text-transparent drop-shadow-[0_6px_30px_color-mix(in_srgb,var(--ground-deep)_70%,transparent)] min-[901px]:text-[clamp(44px,6.2vw,96px)]">
            Which of these is you?
          </h1>
          <p className="mb-0 mt-[26px] max-w-[29em] text-[clamp(17px,1.5vw,21px)] text-[var(--ink-2)]">
            Each audit pack is a set of checks made for one situation. Pick the sentence that sounds like your week, and see what that audit found on real public code.
          </p>
        </div>
      </section>

      <section aria-label="Choose an audit" className={`relative z-[3] max-[900px]:mt-9 min-[901px]:-mt-24 ${WRAP}`}>
        <PackChooser packs={packs} measuredAt={measuredAt} contactEmail={SUPPORT_EMAIL} />
      </section>

      <section aria-labelledby="packs-four" className={`${WRAP} mt-[90px] grid gap-7 min-[901px]:mt-[140px] min-[901px]:grid-cols-[380px_1fr] min-[901px]:gap-16`}>
        <div>
          <h2 id="packs-four" className={SEC_H2}>Four answers, and never a guess</h2>
          <p className="mb-0 mt-[18px] max-w-[22em] text-[var(--ink-2)]">Every audit ends on one of these. When it could not read something, it says so instead of calling it clean.</p>
        </div>
        <ul className="glass m-0 list-none rounded-3xl px-5 py-1 min-[901px]:px-[30px] min-[901px]:py-1.5">
          {ANSWERS.map(([verdict, word, what], i) => (
            <li key={verdict} className={`grid grid-cols-[22px_1fr] items-baseline gap-x-4 gap-y-1 py-5 min-[901px]:grid-cols-[26px_150px_1fr] ${i > 0 ? "border-t border-white/10" : ""}`}>
              <Mark verdict={verdict} size="size-[13px]" />
              <b className="text-[19px] font-semibold">{word}</b>
              <span className="col-start-2 text-base text-[var(--ink-2)] min-[901px]:col-start-auto">{what}</span>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="packs-faq" className={`${WRAP} mt-20 grid gap-8 lg:grid-cols-3 lg:gap-12`}>
        <div>
          <h2 id="packs-faq" className={SEC_H2}>Offline execution, signing, and zero-egress compliance</h2>
          <p className="mb-0 mt-4 text-base text-[var(--ink-2)]">Every pack pairs with <Link href="/product/signed-reports" className="text-[var(--sky)] underline underline-offset-4">signed compliance reports</Link>, <Link href="/enterprise" className="text-[var(--sky)] underline underline-offset-4">enterprise air-gapped deployment</Link>, and the core <Link href="/modules" className="text-[var(--sky)] underline underline-offset-4">module catalog</Link>.</p>
        </div>
        <dl className="glass m-0 rounded-3xl px-6 py-2 lg:col-span-2">
          {PACKS_FAQ.map((item, i) => <div key={item.q} className={`py-5 ${i > 0 ? "border-t border-white/10" : ""}`}><dt className="text-lg font-semibold text-[var(--ink)]">{item.q}</dt><dd className="m-0 mt-2 text-base leading-relaxed text-[var(--ink-2)]">{item.a}</dd></div>)}
        </dl>
      </section>

      <section aria-labelledby="packs-close" className="relative mt-[90px] bg-[radial-gradient(900px_520px_at_80%_40%,color-mix(in_srgb,var(--blue-mark)_26%,transparent)_0,transparent_62%)] pb-20 pt-[70px] min-[901px]:mt-[140px] min-[901px]:pb-[104px] min-[901px]:pt-24">
        <div aria-hidden="true" className="absolute inset-x-0 top-0 h-px bg-[linear-gradient(90deg,transparent,color-mix(in_srgb,white_20%,transparent)_30%,color-mix(in_srgb,var(--sky)_45%,transparent)_50%,color-mix(in_srgb,white_20%,transparent)_70%,transparent)]" />
        <div className={`${WRAP} flex flex-col gap-[26px] min-[901px]:flex-row min-[901px]:items-end min-[901px]:justify-between min-[901px]:gap-10`}>
          <div>
            <h2 id="packs-close" className={SEC_H2}>It runs where your code already is</h2>
            <p className="mb-0 mt-4 max-w-[30em] text-[var(--ink-2)]">Every pack runs offline, on your machine or inside your own network. Your source never leaves it.</p>
          </div>
          <a
            className="btn-primary inline-flex h-[46px] shrink-0 items-center self-start px-6 text-base no-underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--sky)] min-[901px]:self-auto"
            href={`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("Audit packs")}`}
          >
            Talk to us about a pack
          </a>
        </div>
      </section>
    </main>
  );
}
