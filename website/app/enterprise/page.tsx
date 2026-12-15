import type { Metadata } from "next";
import Link from "next/link";
import "../home-flagship.css";
import { MarketingPage, Block } from "../components/marketing/MarketingPage";
import { HardwareLoop } from "../components/visual/HardwareLoop";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { contentMetadata } from "../lib/seo/schema";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";

/**
 * /enterprise — contact-based Enterprise plans (no fixed price, no self-serve tier).
 * Every capability listed is verified directly against bin/gatetest.js and src/core/*.
 */

export const metadata: Metadata = contentMetadata({
  title: "GateTest for Enterprise — contact-based plans",
  description:
    "Running GateTest across a large organisation? Enterprise plans are negotiated per deal: custom scan volume, a raised AI-review budget, priority support, and invoicing on your terms. No fixed price, no self-serve tier.",
  path: "/enterprise",
  keywords: [
    "enterprise code scanning",
    "enterprise static analysis",
    "code quality platform for enterprise",
    "offline air-gapped code verification",
    "signed security compliance pack",
    "org-flat continuous code gate",
  ],
});

const POSTURE = [
  { t: "Least-privilege by design", d: "Scoped App permissions, short-lived installation tokens minted per scan, no long-lived credentials stored." },
  { t: "Fail-closed webhooks", d: "Every event is HMAC-verified. Missing secret rejects — never fails open." },
  { t: "Evidence on every gate", d: "Each pass produces a timestamped report. Audit-ready by construction." },
];
const COVERS = ["Custom scan volume", "A raised AI-review budget", "Priority support", "Invoicing on your terms"];
const CONTACT = `mailto:${SUPPORT_EMAIL}?subject=GateTest%20Enterprise`;

/**
 * What the engine does today for a locked-down environment. Each entry was
 * checked against the code on 2026-11-21: `--offline` (bin/gatetest.js help,
 * src/core/offline.js), GATETEST_REPORT_SIGNING_KEY and `verify-report`
 * (src/core/report-provenance.js, bin/gatetest.js), `--compliance` (help text).
 * Nothing here is a roadmap item; do not add one.
 */
const TODAY = [
  { t: "Runs with no network", d: "gatetest --offline (or GATETEST_OFFLINE=1) sends nothing off the machine: no telemetry upload, no AI calls, no live API ping. Fix and auto-PR are refused with a message, not skipped silently. A check that needs the network says it was not checked. The mode is recorded in the summary and in the signed report." },
  { t: "Reports signed with a key only you hold", d: "Set GATETEST_REPORT_SIGNING_KEY (at least 16 characters) and every JSON report carries an HMAC-SHA256 signature over its provenance and findings digest. gatetest verify-report <file> checks both, and a report made without the key says it is unsigned." },
  { t: "Compliance evidence pack", d: "gatetest --compliance writes the findings filed under OWASP Top 10 2021 and CIS Controls v8, control by control, with the raw results and the signed provenance." },
];

const TOPOLOGIES = [
  { name: "Hosted Org Gate", tag: "GitHub App", body: "Scoped App permissions with short-lived installation tokens minted per scan and zero long-lived credentials stored. Every webhook is HMAC-verified and fails closed if a signing secret is absent." },
  { name: "Self-Hosted Runner CI", tag: "Your build perimeter", body: "Run the proprietary @gatetest/cli inside GitHub Actions, GitLab CI, or private self-hosted runners. Source trees stay inside your compute boundary while emitting PR-diff verdicts, SARIF, and signed JSON." },
  { name: "Air-Gapped --offline Appliance", tag: "Zero egress", body: "Execute gatetest --offline (or GATETEST_OFFLINE=1) on isolated workstations or locked-down networks. Outbound network calls are refused, offline mode is stamped in provenance, and network checks report NOT CHECKED." },
];

const AUDIT_EVIDENCE = [
  { title: "Signed JSON provenance", body: "Every signed run binds engine version, Node runtime, gate status, policy SHA-256 (.gatetest.json and .gatetestignore), suppressions, notChecked files, and a canonical findings SHA-256 digest under your HMAC-SHA256 key." },
  { title: "Independent verification command", body: "Internal audit, security review, or M&A technical due-diligence teams run gatetest verify-report <file> offline. Editing a single finding or policy rule invalidates the digest immediately." },
  { title: "OWASP Top 10 & CIS Controls v8 filing", body: "gatetest --compliance maps findings control by control across OWASP Top 10 2021 and CIS Controls v8, naming every module that ran and every control with no mapped check instead of inflating passes." },
];

const ROLLOUT = [
  { step: "01 · Evaluate locally", body: "Start with zero procurement friction: scan a public repository in the free Playground or install @gatetest/cli locally to inspect real deterministic findings on your own codebase." },
  { step: "02 · Baseline existing debt", body: "Run gatetest baseline --init to snapshot current findings into .gatetest/baseline.json. Legacy issues stay visible and tracked per file while day-one merges block only new regressions." },
  { step: "03 · Enforce across every repo", body: "Roll out PR-diff gates, No-Slop checks, offline Audit Packs, and signed compliance packs across every organisation repository with custom scan volume, priority support, and negotiated invoicing." },
];

export default function EnterprisePage() {
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "Enterprise" }]}
      hero={{
        badge: "Contact-based plans",
        title: "The same gate at org scale, with the paperwork.",
        lede: "Scoped App permissions, short-lived installation tokens, HMAC-verified webhooks and a timestamped report on every gate pass. Add custom scan volume, a raised AI-review budget, priority support and invoicing on your terms.",
        audience: "platform and security teams rolling GateTest out across a large organisation.",
        primary: { label: "Talk to us", href: CONTACT },
        secondary: { label: "Run the free scan", href: "/playground" },
        visual: (
          <div style={{ display: "grid", gap: 16 }}>
            <HardwareLoop
              src="/hero/sovereign-appliance-loop.mp4"
              poster="/hero/sovereign-appliance-poster.jpg"
              caption="Offline & org-scale enterprise verification"
              badge="--offline · verify-report"
              priority
            />
            <figure className="mk-visual" style={{ margin: 0 }}>
              <div className="mk-glass mk-feat" data-cols="2" style={{ gridTemplateColumns: "1fr" }}>
                <div>
                  <h3>Enterprise</h3>
                  <p>Running GateTest across a large organisation? We shape a plan around you.</p>
                  <ul className="mk-prose" style={{ paddingLeft: "1.2em", marginTop: 16 }}>
                    {COVERS.map((c) => <li key={c}>{c}</li>)}
                  </ul>
                </div>
              </div>
              <figcaption className="mk-cap">There is no fixed Enterprise price and no self-serve Enterprise tier. Terms are negotiated per deal.</figcaption>
            </figure>
          </div>
        ),
      }}
      proof={{ figures: [
        { value: TOTAL_MODULES, label: "modules: the same gate every plan runs" },
        { value: "HMAC", label: "every webhook verified, failing closed when the secret is missing" },
        { value: "3", label: "answers on every report: passed, found, not checked" },
      ] }}
      features={{
        title: "Built to be reviewed by your security team",
        items: POSTURE.map((p) => ({ title: p.t, body: p.d })),
      }}
      faq={[
        { q: "Is there an Enterprise price?", a: "No. There is no fixed Enterprise price and no self-serve Enterprise tier. Terms, volume, and invoicing are negotiated per deal." },
        { q: "Do I need a contract to evaluate it?", a: "No. The engine runs on your own machine, and the free scan covers a public repository with no signup." },
        { q: "Where is the security posture written down?", a: "On the Trust and Security page, including our least-privilege App permissions, fail-closed HMAC webhook verification, and data-handling boundaries." },
        { q: "Can GateTest run completely air-gapped with zero outbound traffic?", a: "Yes. Run gatetest --offline or set GATETEST_OFFLINE=1 on your own runners or workstations. Telemetry, AI calls, and live API pings are disabled, and any check requiring network access is explicitly marked NOT CHECKED." },
        { q: "How do CISO and M&A reviewers verify that a report was not altered?", a: "Set GATETEST_REPORT_SIGNING_KEY during the scan and hand reviewers the signed JSON report. Running gatetest verify-report <file> confirms both the HMAC-SHA256 signature and the canonical findings digest offline." },
        { q: "How do we roll GateTest out across legacy repositories without halting engineering?", a: "Use gatetest baseline --init to record existing findings in version control, then enforce PR-diff blocking so teams stop new defects immediately while burning down historical debt on their own schedule." },
      ]}
      closing={{ title: "Evaluating GateTest for a team?", body: "You do not need a contract to start. Run the engine yourself, then talk to us about scale.", primary: { label: "Talk to us", href: CONTACT }, secondary: { label: "Trust and security", href: "/trust" }, buy: false }}
    >
      <Block title="One gate, at every scale">
        <p className="mk-prose">
          The same gate, and the same <Link href="/modules">{TOTAL_MODULES} modules</Link>, that every other plan runs. Read the full security posture on <Link href="/trust">Trust &amp; Security</Link>, or see where GateTest sits next to other tools on <Link href="/compare">Compare</Link>.
        </p>
      </Block>

      <Block title="Deployment topologies for every security perimeter" lede="Run the exact same deterministic engine whether you prefer a managed GitHub App, self-hosted CI runners, or strictly air-gapped execution.">
        <div className="mk-glass mk-feat" data-cols="3">
          {TOPOLOGIES.map((t) => <div key={t.name}><span className="mk-mono" style={{ color: "var(--sky)", fontSize: 13 }}>{t.tag}</span><h3>{t.name}</h3><p>{t.body}</p></div>)}
        </div>
      </Block>
      <Block title="CISO & M&A audit evidence by construction" lede="Tamper-evident artifacts and deterministic zero-egress verification built into the engine—not assembled manually before an audit.">
        <div className="mk-glass mk-feat" data-cols="3">
          {AUDIT_EVIDENCE.map((item) => <div key={item.title}><h3>{item.title}</h3><p>{item.body}</p></div>)}
        </div>
        <p className="mk-prose" style={{ marginTop: 18 }}>Inspect a full line-by-line sample on <Link href="/product/signed-reports">Signed reports &amp; compliance pack</Link> or browse domain-specific offline <Link href="/packs">Audit Packs</Link>.</p>
      </Block>
      <Block title="Three-step organisation rollout" lede="Adopt one unified gate across every repository without freezing active product delivery.">
        <div className="mk-glass mk-feat" data-cols="3">
          {ROLLOUT.map((r) => <div key={r.step}><h3>{r.step}</h3><p>{r.body}</p></div>)}
        </div>
      </Block>
      <Block title="For a network you do not trust, and auditors who do not take our word" lede="Available today. These run from the command line on your own machine or runner. Options and install steps are in the developer documentation.">
        <div className="mk-glass mk-feat" data-cols="3">
          {TODAY.map((x) => <div key={x.t}><h3>{x.t}</h3><p>{x.d}</p></div>)}
        </div>
        <p className="mk-prose" style={{ marginTop: 16 }}><Link href="/developers">Developer documentation</Link>{" · "}<Link href="/trust">Trust &amp; Security</Link></p>
      </Block>
    </MarketingPage>
  );
}
