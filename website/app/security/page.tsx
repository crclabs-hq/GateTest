import "../proof-page.css";
import Link from "next/link";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { breadcrumbSchema, contentMetadata, jsonLd } from "@/app/lib/seo/schema";
import questionnaireRaw from "@/app/data/security-questionnaire.json";
import {
  IN_SCOPE,
  OUT_OF_SCOPE,
  REPORT_CONTENTS,
  RESPONSE_STEPS,
  SAFE_HARBOUR,
  SECURITY_CONTACT,
  SECURITY_TXT_URL,
} from "./disclosure-policy";
import { QuestionnaireTable, type SecurityQuestionnaireData } from "./QuestionnaireTable";

const QUESTIONNAIRE = questionnaireRaw as SecurityQuestionnaireData;

const SUMMARY = QUESTIONNAIRE.rows.reduce(
  (acc, row) => {
    acc[row.status] += 1;
    acc.total += 1;
    return acc;
  },
  { available: 0, partial: 0, not_available: 0, total: 0 },
);

export const metadata = contentMetadata({
  title: "Security questionnaire and vulnerability disclosure | GateTest",
  description:
    "Code-verified answers to the enterprise security questionnaire (available, partial, or not available) alongside GateTest's vulnerability disclosure policy and safe harbour.",
  path: "/security",
});

const MAILTO = `mailto:${SECURITY_CONTACT}?subject=${encodeURIComponent("Security report")}`;

export default function SecurityPage() {
  return (
    <main className="pp">
      <NonceScript
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Trust", path: "/trust" }, { name: "Security" }])) }} /* gluecron:allow-static-scan — ld+json built from constant literals; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */
      />

      <section className="pp-hero" aria-labelledby="sec-h1">
        <div className="pp-hero-art" data-flip aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/images/home/scan-1600.webp" alt="" width={1600} height={895} fetchPriority="high" decoding="async" />
        </div>
        <div className="pp-hero-scrim" aria-hidden="true" />
        <div className="pp-in">
          <nav className="pp-crumbs" aria-label="Breadcrumb">
            <ol>
              <li><Link href="/">GateTest</Link></li>
              <li><Link href="/trust">Trust</Link></li>
              <li aria-current="page">Security</li>
            </ol>
          </nav>
          <div className="pp-hero-grid">
            <div>
              <h1 id="sec-h1">Security facts backed by code</h1>
              <p className="pp-lede">
                Every enterprise questionnaire row below cites the repository file that enforces it or states plainly that
                it is not available. Vulnerability disclosure terms and safe harbour follow on the same page.
              </p>
              <div className="pp-acts">
                <a className="btn-primary pp-btn" href="#questionnaire">Read the questionnaire</a>
                <a className="btn-secondary pp-btn" href="#disclosure">Report a vulnerability</a>
              </div>
            </div>
            <div className="pp-plate pp-plate-pad">
              <h2 style={{ fontSize: 23, letterSpacing: "-0.02em", maxWidth: "none" }}>Questionnaire snapshot</h2>
              <p className="pp-body" style={{ margin: "10px 0 0" }}>
                {SUMMARY.total} rows verified against code on {QUESTIONNAIRE.lastVerified}:
              </p>
              <ul className="pp-rows" data-plain style={{ marginTop: 14 }}>
                <li>
                  <span className="pp-orb" aria-hidden="true" />
                  <span className="pp-v"><b style={{ color: "var(--ink)", fontWeight: 600 }}>{SUMMARY.available} available.</b> Enforced in code with verified file paths.</span>
                </li>
                <li>
                  <span className="pp-dia" aria-hidden="true" />
                  <span className="pp-v"><b style={{ color: "var(--ink)", fontWeight: 600 }}>{SUMMARY.partial} partial.</b> Implemented with explicit, documented limits.</span>
                </li>
                <li>
                  <span className="pp-ring" aria-hidden="true" />
                  <span className="pp-v"><b style={{ color: "var(--ink)", fontWeight: 600 }}>{SUMMARY.not_available} not available.</b> Unbuilt controls and unheld certifications.</span>
                </li>
              </ul>
            </div>
          </div>
        </div>
      </section>

      <section className="pp-sec" id="questionnaire" data-glow="l" data-band aria-labelledby="sec-q">
        <div className="pp-in">
          <h2 id="sec-q">Enterprise security questionnaire</h2>
          <p className="pp-sec-lede">{QUESTIONNAIRE.policy}</p>
          <div className="pp-plate pp-plate-pad" style={{ marginTop: "clamp(24px, 3vw, 36px)" }}>
            <div className="pp-cols">
              <div>
                <h3><span className="pp-orb" aria-hidden="true" />Available ({SUMMARY.available})</h3>
                <p>Backed by live repository code paths verified by automated tests.</p>
              </div>
              <div>
                <h3><span className="pp-dia" aria-hidden="true" />Partial ({SUMMARY.partial})</h3>
                <p>Implemented in part; known limits are stated in the answer row.</p>
              </div>
              <div>
                <h3><span className="pp-ring" aria-hidden="true" />Not available ({SUMMARY.not_available})</h3>
                <p>Not built or not certified today; never implied or counted as passed.</p>
              </div>
            </div>
          </div>
          <QuestionnaireTable data={QUESTIONNAIRE} />
        </div>
      </section>

      <section className="pp-sec" id="disclosure" data-glow="r" aria-labelledby="sec-next">
        <div className="pp-in pp-two">
          <div>
            <h2 id="sec-next">Report a vulnerability</h2>
            <p className="pp-sec-lede">
              We read every report, answer within five business days, and will not take action against good-faith research.
              Write to <a className="pp-link" href={MAILTO}>{SECURITY_CONTACT}</a>.
            </p>
            <div className="pp-acts">
              <a className="btn-primary pp-btn" href={MAILTO}>E-mail your report</a>
              <a className="btn-secondary pp-btn" href="#safe-harbour">Read the safe harbour</a>
            </div>
          </div>
          <div className="pp-plate pp-plate-pad">
            <ol className="pp-steps">
              {RESPONSE_STEPS.map((s) => (
                <li key={s.when}>
                  <b>{s.when}</b>
                  <p>{s.what}</p>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </section>

      <section className="pp-sec" data-glow="l" data-band aria-labelledby="sec-include">
        <div className="pp-in pp-two">
          <div>
            <h2 id="sec-include">What to put in the report</h2>
            <p className="pp-sec-lede">
              Plain text is fine. Do not attach other people&apos;s data: describe it, and we will ask for more if we need it.
            </p>
          </div>
          <div className="pp-plate pp-plate-pad">
            <ul className="pp-rows" data-plain>
              {REPORT_CONTENTS.map((c) => (
                <li key={c}>
                  <span className="pp-orb" aria-hidden="true" />
                  <span className="pp-v">{c}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      <section className="pp-sec" data-glow="r" aria-labelledby="sec-scope">
        <div className="pp-in">
          <h2 id="sec-scope">Disclosure scope</h2>
          <p className="pp-sec-lede">
            If you are unsure whether something is in scope, ask before you test it.
          </p>
          <div className="pp-plate pp-plate-pad" style={{ marginTop: "clamp(28px, 3vw, 44px)" }}>
            <div className="pp-cols" data-two>
              <div>
                <h3><span className="pp-orb" aria-hidden="true" />In scope</h3>
                <ul className="pp-rows" data-plain style={{ marginTop: 8 }}>
                  {IN_SCOPE.map((c) => (
                    <li key={c}><span className="pp-orb" aria-hidden="true" /><span className="pp-v">{c}</span></li>
                  ))}
                </ul>
              </div>
              <div>
                <h3><span className="pp-ring" aria-hidden="true" />Out of scope</h3>
                <ul className="pp-rows" data-plain style={{ marginTop: 8 }}>
                  {OUT_OF_SCOPE.map((c) => (
                    <li key={c}><span className="pp-ring" aria-hidden="true" /><span className="pp-v">{c}</span></li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="pp-sec" id="safe-harbour" data-glow="l" data-band aria-labelledby="sec-harbour">
        <div className="pp-in pp-two">
          <div>
            <h2 id="sec-harbour">Safe harbour</h2>
            <p className="pp-sec-lede">
              Good-faith research is welcome here, and this is the promise that goes with it.
            </p>
          </div>
          <div className="pp-plate pp-plate-pad">
            <p className="pp-body" style={{ margin: 0 }}>{SAFE_HARBOUR}</p>
          </div>
        </div>
      </section>

      <section className="pp-close" aria-labelledby="sec-close">
        <div className="pp-hero-art" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/images/home/passed-1600.webp" alt="" width={1600} height={895} loading="lazy" decoding="async" />
        </div>
        <div className="pp-hero-scrim" aria-hidden="true" />
        <div className="pp-in pp-close-in">
          <h2 id="sec-close">Need more detail?</h2>
          <p className="pp-sec-lede">
            The disclosure policy is also published at <a className="pp-link" href={SECURITY_TXT_URL}>security.txt</a>. For
            full infrastructure and data handling detail, read <Link className="pp-link" href="/trust">Trust and security</Link>.
          </p>
          <div className="pp-acts">
            <a className="btn-primary pp-btn" href={MAILTO}>E-mail security</a>
            <Link className="btn-secondary pp-btn" href="/trust">Read Trust and security</Link>
          </div>
        </div>
      </section>
    </main>
  );
}
