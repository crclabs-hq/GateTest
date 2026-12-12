import Link from "next/link";
import PageHero from "../components/site/PageHero";
import { CascadeWorkflowSections, PANEL_CLASS, VERDICT_CLASS } from "../components/site/CascadeWorkflowSections";
import { SITE_URL, SUPPORT_EMAIL } from "@/app/lib/site-url";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { jsonLd } from "@/app/lib/seo/schema";
import { ScanCta } from "@/app/components/ScanCta";
import { offersWhenOpen, schemaPrice } from "@/app/lib/seo/offers";
import { CASCADE_RULES, LIMITATIONS, USE_CASES, STEPS, STAGES } from "./data";

/** Public marketing page for Pipeline Trace — mirrors `website/app/lib/pipeline-trace/correlator.js`. */
export default function PipelineTracePage() {
  // off-by-default: 2026-11-19 launch badges are a public claim that is true only after a launch happens (class d); docs/ops/FEATURE-SWITCHES.md
  const showLaunchBadges = process.env.NEXT_PUBLIC_LAUNCH_HN === "1";
  // off-by-default: 2026-11-19 the counter has no stats endpoint behind it (class c); docs/ops/FEATURE-SWITCHES.md
  const showLiveCounter = process.env.NEXT_PUBLIC_LIVE_COUNTER === "1";

  const schema = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "GateTest Pipeline Trace",
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Web, Linux, macOS",
    description:
      "GateTest Pipeline Trace checks source HEAD, latest CI, latest deploy, and the live URL — then localises divergence to one stage via a 10-rule cascade.",
    offers: offersWhenOpen({
      "@type": "Offer",
      name: "Quick Scan",
      description: "Pipeline Trace itself runs from the operator console; the Quick scan is the self-serve entry point.",
      price: schemaPrice("quick"),
      priceCurrency: "USD",
      url: `${SITE_URL}/scan`,
    }),
    url: `${SITE_URL}/pipeline-trace`,
    publisher: { "@type": "Organization", name: "GateTest", url: SITE_URL },
  };

  return (
    <div className="bg-background">
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(schema) }} /* gluecron:allow-static-scan — ld+json built from this page's constant data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />
      <main>
        <PageHero
          eyebrow="Deploy-chain divergence localisation"
          title={
            <>
              <span className="gradient-text">Pipeline Trace</span>
              <br />
              <span className="text-3xl sm:text-4xl lg:text-5xl">finds where the deploy is stuck.</span>
            </>
          }
          lede="Source HEAD, latest CI, latest deploy, live URL — four probes, one verdict. A 10-rule cascade names the stage holding your update."
          actions={
            <>
              <ScanCta href="/scan" className="btn-cta inline-flex items-center justify-center px-6 py-3 text-sm" label="Run a scan" />
              <a href="#how-it-works" className="btn-secondary inline-flex items-center justify-center px-6 py-3 text-sm">
                See it in action
              </a>
              <p className="basis-full mt-3 text-xs text-muted leading-relaxed">
                Free local CLI · Deterministic 10-rule cascade — no model call in the verdict
              </p>
            </>
          }
        >
          <div className={`${PANEL_CLASS} p-5 sm:p-7`}>
            <div className="text-2xs uppercase tracking-widest text-panel-muted font-mono mb-4">Pipeline trace verdict</div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-6">
              {STAGES.map((s, i) => (
                <div key={s.name} className={`rounded-lg border ${s.border} p-3 bg-gradient-to-b ${s.color}`}>
                  <div className={`text-2xs font-mono font-bold ${s.panelText}`}>{i + 1}.{s.name}</div>
                  <div className="text-panel-muted text-2xs mt-1.5 font-mono">{i < 2 ? "a3f9c12" : "8c1bea0"}</div>
                </div>
              ))}
            </div>
            <div className={`${VERDICT_CLASS} p-4`}>
              <div className="text-2xs uppercase tracking-widest text-teal-300 font-mono mb-1">Verdict: DEPLOY · high confidence</div>
              <div className="text-sm font-medium leading-snug">Last deploy is behind CI</div>
              <div className="text-panel-muted text-xs mt-2 leading-relaxed">
                Rule 5 — CI succeeded on a3f9c12 (matches source HEAD), but the latest deploy is for an older commit 8c1bea0.
              </div>
            </div>
          </div>
        </PageHero>

        <CascadeWorkflowSections
          stages={STAGES}
          stageGridClass="grid sm:grid-cols-2 md:grid-cols-4 gap-4"
          stageCardPadding="p-5"
          numberedStages
          answersTitle="Where between the merged commit and what the user sees is the update stuck?"
          answersLede="Four stages, in order. Each stage compares against its predecessor. The first divergence is the answer."
          id="how-it-works"
          howItWorksEyebrow="How it works"
          howItWorksTitle="Four probes. One verdict."
          steps={STEPS}
          flowStages={
            <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-center mb-6">
              {STAGES.map((s, idx) => (
                <div key={s.name} className="flex-1 flex md:items-center gap-3">
                  <div className={`flex-1 rounded-lg border ${s.border} p-4 bg-gradient-to-b ${s.color}`}>
                    <div className={`text-2xs font-mono font-bold ${s.panelText} mb-1`}>STAGE {idx + 1}</div>
                    <div className="font-semibold text-sm">{s.name}</div>
                    <div className="text-panel-muted text-xs mt-1">{s.role}</div>
                  </div>
                  {idx < STAGES.length - 1 ? (
                    <div className="text-panel-muted font-mono text-lg hidden md:block" aria-hidden="true">→</div>
                  ) : null}
                </div>
              ))}
            </div>
          }
          flowVerdictLabel="Cascade verdict"
          flowVerdictHeading="The divergence point is HERE."
          flowVerdictDetail="Stage · confidence · headline · rationale · recommended next action."
          rulesTitle="10 rules. No magic. Read them yourself."
          rulesLede={
            <>
              Top-down. First match wins. Each rule maps a combination of stage states to one verdict. The full source is at{" "}
              <code className="text-accent text-sm">website/app/lib/pipeline-trace/correlator.js</code>.
            </>
          }
          rules={CASCADE_RULES}
          limitationsEyebrow="Honest limitations"
          limitationsTitle="What pipeline trace does NOT do."
          limitationsLede="We do not ship claims we cannot defend. Here is what pipeline trace cannot tell you."
          limitations={LIMITATIONS}
          useCasesTitle="When to reach for pipeline trace"
          useCases={USE_CASES}
          operatorNote={`Pipeline Trace is an operator-console tool today — GateTest staff run it from the admin console; it is not yet a self-serve purchase. E-mail ${SUPPORT_EMAIL} if you want it run against your pipeline. The scan button below runs a standard repo scan.`}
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
