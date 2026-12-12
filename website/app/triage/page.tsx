import Link from "next/link";
import PageHero from "../components/site/PageHero";
import { CascadeWorkflowSections, PANEL_CLASS, VERDICT_CLASS } from "../components/site/CascadeWorkflowSections";
import { SITE_URL, SUPPORT_EMAIL } from "@/app/lib/site-url";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { jsonLd } from "@/app/lib/seo/schema";
import { ScanCta } from "@/app/components/ScanCta";
import { offersWhenOpen, schemaPrice } from "@/app/lib/seo/offers";
import { CASCADE_RULES, LIMITATIONS, USE_CASES, STEPS, STAGE_ICONS } from "./data";

/** Public marketing page for Triage — mirrors `website/app/lib/triage/correlator.js`. */
export default function TriagePage() {
  // off-by-default: 2026-11-19 launch badges are a public claim that is true only after a launch happens (class d); docs/ops/FEATURE-SWITCHES.md
  const showLaunchBadges = process.env.NEXT_PUBLIC_LAUNCH_HN === "1";
  // off-by-default: 2026-11-19 the counter has no stats endpoint behind it (class c); docs/ops/FEATURE-SWITCHES.md
  const showLiveCounter = process.env.NEXT_PUBLIC_LIVE_COUNTER === "1";

  const schema = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "GateTest Triage",
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Web, Linux, macOS",
    description:
      "GateTest Triage runs source, server, and browser scans in parallel and applies a 9-rule cascade to localise the bug to one layer.",
    offers: offersWhenOpen({
      "@type": "Offer",
      name: "Quick Scan",
      description: "Triage itself runs from the operator console; the Quick scan is the self-serve entry point.",
      price: schemaPrice("quick"),
      priceCurrency: "USD",
      url: `${SITE_URL}/scan`,
    }),
    url: `${SITE_URL}/triage`,
    publisher: { "@type": "Organization", name: "GateTest", url: SITE_URL },
  };

  return (
    <div className="bg-background">
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(schema) }} /* gluecron:allow-static-scan — ld+json built from this page's constant data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />
      <main>
        <PageHero
          eyebrow="Cross-layer bug localisation"
          title={
            <>
              <span className="gradient-text">Triage</span>
              <br />
              <span className="text-3xl sm:text-4xl lg:text-5xl">finds where the bug lives.</span>
            </>
          }
          lede="Three scans in parallel — source, server, browser — fed to a 9-rule cascade that localises the failure to ONE layer. Built for the moments when nobody knows whose problem it is."
          actions={
            <>
              <ScanCta href="/scan" className="btn-cta inline-flex items-center justify-center px-6 py-3 text-sm" label="Run a scan" />
              <a href="#how-it-works" className="btn-secondary inline-flex items-center justify-center px-6 py-3 text-sm">
                See it in action
              </a>
              <p className="basis-full mt-3 text-xs text-muted leading-relaxed">
                Free local CLI · Deterministic 9-rule cascade — no model call in the verdict
              </p>
            </>
          }
        >
          <div className={`${PANEL_CLASS} p-5 sm:p-7`}>
            <div className="text-2xs uppercase tracking-widest text-panel-muted font-mono mb-4">Triage verdict</div>
            <div className="grid grid-cols-3 gap-2 sm:gap-3 mb-6">
              {STAGE_ICONS.map((s) => (
                <div key={s.name} className={`rounded-lg border ${s.border} p-3 bg-gradient-to-b ${s.color}`}>
                  <div className={`text-2xs font-mono font-bold ${s.panelText}`}>{s.name}</div>
                  <div className="text-panel-muted text-2xs mt-1.5 leading-snug">scan ok</div>
                </div>
              ))}
            </div>
            <div className={`${VERDICT_CLASS} p-4`}>
              <div className="text-2xs uppercase tracking-widest text-teal-300 font-mono mb-1">Verdict: SOURCE · high confidence</div>
              <div className="text-sm font-medium leading-snug">Browser runtime errors trace back to source-level bugs</div>
              <div className="text-panel-muted text-xs mt-2 leading-relaxed">
                Rule 4 — the runtime failures observed in the browser correspond to error-handling or async iteration findings flagged statically.
              </div>
            </div>
          </div>
        </PageHero>

        <CascadeWorkflowSections
          stages={STAGE_ICONS}
          stageGridClass="grid sm:grid-cols-3 gap-5"
          stageCardPadding="p-6"
          answersTitle="Where between the source, server, and browser is the bug?"
          answersLede="One question, one workflow. Three layers scan in parallel; the correlator collapses the combined signal into a single localised verdict so the right team picks up the right work."
          id="how-it-works"
          howItWorksEyebrow="How it works"
          howItWorksTitle="Four steps. One verdict."
          steps={STEPS}
          flowStages={
            <div className="grid sm:grid-cols-3 gap-4 mb-6">
              {STAGE_ICONS.map((s, idx) => (
                <div key={s.name} className="relative">
                  <div className={`rounded-lg border ${s.border} p-4 bg-gradient-to-b ${s.color}`}>
                    <div className={`text-2xs font-mono font-bold ${s.panelText} mb-2`}>STAGE {idx + 1} · {s.name}</div>
                    <div className="text-panel-muted text-xs">{s.role}</div>
                  </div>
                </div>
              ))}
            </div>
          }
          flowVerdictLabel="Correlator verdict"
          flowVerdictHeading="The bug lives HERE."
          flowVerdictDetail="Headline · confidence · rationale · recommended next step."
          rulesTitle="9 rules. No magic. Read them yourself."
          rulesLede={
            <>
              Top-down. First match wins. Each rule maps a specific combination of layer signals to a verdict. The full source is at{" "}
              <code className="text-accent text-sm">website/app/lib/triage/correlator.js</code>.
            </>
          }
          rules={CASCADE_RULES}
          limitationsEyebrow="Honest limitations"
          limitationsTitle="What triage does NOT do."
          limitationsLede="We do not ship claims we cannot defend. Here is what triage cannot tell you, in plain language."
          limitations={LIMITATIONS}
          useCasesTitle="When to reach for triage"
          useCases={USE_CASES}
          operatorNote={`Triage is an operator-console tool today — GateTest staff run it from the admin console; it is not yet a self-serve purchase. E-mail ${SUPPORT_EMAIL} if you want it run against your site. The scan button below runs a standard repo scan.`}
          showLaunchBadges={showLaunchBadges}
          showLiveCounter={showLiveCounter}
          finalCtaLink={
            <Link
              href="/scan"
              className="inline-flex items-center justify-center px-8 py-3.5 rounded-xl font-semibold bg-accent-light text-panel hover:bg-teal-300 transition-colors"
            >
              Run a scan
            </Link>
          }
        />
      </main>
    </div>
  );
}
