import "../../proof-page.css";
import "../../home-flagship.css";
import Link from "next/link";
import { HardwareLoop } from "@/app/components/visual/HardwareLoop";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { breadcrumbSchema, canonicalUrl, contentMetadata, faqSchema, jsonLd } from "@/app/lib/seo/schema";
import { offersWhenOpen } from "@/app/lib/seo/offers";
import { npxCommand } from "@/app/lib/cli-invocation";
import {
  CAPTION,
  CIS_SAMPLE_TOTALS,
  NOT_COVERED,
  OWASP_SAMPLE,
  PACKS,
  PROVENANCE_ROWS,
  SIGNATURE_BLOCK,
  VERIFY_STEPS,
  type Status,
} from "./signed-reports-data";

export const metadata = contentMetadata({
  title: "Signed reports and compliance pack | GateTest",
  description:
    "Every GateTest JSON report carries a signed record of what ran and what was found. gatetest verify-report checks it, and --compliance files the findings under OWASP Top 10 and CIS Controls v8, control by control.",
  path: "/product/signed-reports",
});

const MARK: Record<Status, { cls: string; word: string }> = {
  pass: { cls: "pp-orb", word: "Pass" },
  fail: { cls: "pp-sq", word: "Fail" },
  warn: { cls: "pp-dia", word: "Warn" },
};

const RUN_IT = [
  { b: "Run a scan with a signing key", p: "Set GATETEST_REPORT_SIGNING_KEY to a secret of 16 characters or more, then scan with the compliance flag.", cmd: `GATETEST_REPORT_SIGNING_KEY=<your key> ${npxCommand("--suite quick --compliance")}` },
  { b: "Hand over the files", p: "The pack is a readable Markdown file and a JSON file with the raw results, written to the report folder. Give the auditor the JSON.", cmd: ".gatetest/reports/gatetest-compliance-latest.json" },
  { b: "Let them check it", p: "Whoever holds the key runs one command. A file that was changed after signing is reported as not verified, with the reason.", cmd: npxCommand("verify-report gatetest-compliance-latest.json") },
];

const SIGNED_REPORTS_FAQ = [
  { q: "What cryptographic mechanism signs a GateTest report?", a: "When GATETEST_REPORT_SIGNING_KEY is set to a secret of at least 16 characters, GateTest signs the provenance object and canonical findings SHA-256 digest with HMAC-SHA256. Any post-run edit to findings, gate status, or policy breaks verification." },
  { q: "How does an auditor or reviewer verify a report offline?", a: "They run gatetest verify-report <file> with the signing key. The command recomputes the canonical findings digest and signature locally with zero network calls and prints VERIFIED or NOT VERIFIED with the exact mismatch reason." },
  { q: "What happens if a scan runs without a signing key?", a: "The report explicitly records unsigned rather than emitting a placeholder or decorative signature field, so reviewers can never mistake an unsigned artifact for a verified one." },
  { q: "Which compliance frameworks does --compliance map today?", a: "The compliance pack maps findings control by control under OWASP Top 10 2021 and CIS Controls v8 only, naming every module that ran and every module that did not run. It emits verifiable technical evidence for reviewers rather than formal regulatory attestation." },
  { q: "Can an unparsed or deferred module still produce a Pass?", a: "No. Controls with no mapped module that ran are reported as not checked, and oversized or unreadable files are listed inside the signed notChecked provenance field." },
];

export default function SignedReportsPage() {
  const schema = [
    breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Product", path: "/modules" }, { name: "Signed reports and compliance pack" }]),
    { "@context": "https://schema.org", "@type": "Product", name: "GateTest Signed Reports and Compliance Pack", description: "Every GateTest JSON report carries an HMAC-SHA256 signed provenance record and findings digest verified by gatetest verify-report, with OWASP Top 10 2021 and CIS Controls v8 filing.", brand: { "@type": "Brand", name: "GateTest" }, category: "DeveloperApplication", url: canonicalUrl("/product/signed-reports"), offers: offersWhenOpen({ "@type": "Offer", price: "0", priceCurrency: "USD", availability: "https://schema.org/InStock" }) },
    faqSchema(SIGNED_REPORTS_FAQ),
  ];
  return (
    <main className="pp">
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(schema) }} /* gluecron:allow-static-scan — ld+json built from constant literals; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />

      <section className="pp-hero" aria-labelledby="sr-h1">
        <div className="pp-hero-art" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/images/home/passed-1600.webp" alt="" width={1600} height={895} fetchPriority="high" decoding="async" />
        </div>
        <div className="pp-hero-scrim" aria-hidden="true" />
        <div className="pp-in">
          <nav className="pp-crumbs" aria-label="Breadcrumb">
            <ol>
              <li><Link href="/">GateTest</Link></li>
              <li><Link href="/modules">Product</Link></li>
              <li aria-current="page">Signed reports and compliance pack</li>
            </ol>
          </nav>
          <div className="pp-hero-grid">
            <div>
              <h1 id="sr-h1">Evidence your auditor can verify</h1>
              <p className="pp-lede">
                Every GateTest report records which checks ran, which did not, and a fingerprint of what was found, then signs
                the record. Change one finding afterwards and the check says so.
              </p>
              <div className="pp-acts">
                <a className="btn-primary pp-btn" href="#sample">See a real pack</a>
                <a className="btn-secondary pp-btn" href="#run-it">Run it yourself</a>
              </div>
            </div>
            <div style={{ display: "grid", gap: 16 }}>
              <HardwareLoop
                src="/hero/ed25519-seal-loop.mp4"
                poster="/hero/ed25519-seal-poster.jpg"
                caption="Tamper-evident signed report verification"
                badge="verify-report"
                priority
              />
              <div className="pp-plate pp-plate-pad pp-term" role="group" aria-label="Three runs of gatetest verify-report on one real file">
              {VERIFY_STEPS.map((s) => (
                <div className="pp-term-step" key={s.cmd}>
                  <p className="pp-term-why">{s.why}</p>
                  <pre className="pp-cmd">{s.cmd}</pre>
                  <p className="pp-verdict" data-found={s.found ? "" : undefined}>
                    <span className={s.found ? "pp-sq" : "pp-orb"} aria-hidden="true" />
                    {s.verdict}
                  </p>
                  <pre className="pp-out">{s.detail}</pre>
                </div>
              ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="pp-sec" data-glow="r" aria-labelledby="sr-signed">
        <div className="pp-in pp-two">
          <div>
            <h2 id="sr-signed">What the signature covers</h2>
            <p className="pp-sec-lede">
              The signed record, called provenance, is built from the run itself. Nothing in it is typed by hand, and the
              findings are not stored in it: a digest of them is, so editing either side breaks the match.
            </p>
          </div>
          <div className="pp-plate pp-plate-pad">
            <ul className="pp-rows">
              {PROVENANCE_ROWS.map((r) => (
                <li key={r.k}>
                  <span className="pp-k">{r.k}</span>
                  <span className="pp-v">{r.v}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      <section className="pp-sec" id="sample" data-glow="l" data-band aria-labelledby="sr-sample">
        <div className="pp-in">
          <h2 id="sr-sample">A real pack, line by line</h2>
          <p className="pp-sec-lede">{CAPTION}</p>
          <div className="pp-plate pp-plate-pad" style={{ marginTop: "clamp(28px, 3vw, 44px)" }}>
            <div className="pp-tablewrap">
              <table className="pp-table">
                <caption>OWASP Top 10 2021: 6 pass, 3 fail, 1 warn, 0 not checked</caption>
                <thead>
                  <tr>
                    <th scope="col">Control</th>
                    <th scope="col">Title</th>
                    <th scope="col">Status</th>
                    <th scope="col">Modules that ran</th>
                    <th scope="col">Not run</th>
                  </tr>
                </thead>
                <tbody>
                  {OWASP_SAMPLE.map((r) => {
                    const m = MARK[r.status];
                    return (
                      <tr key={r.id}>
                        <th scope="row" className="pp-ctl">{r.id}</th>
                        <td>{r.title}</td>
                        <td>
                          <span className="pp-status" data-found={r.status === "fail" ? "" : undefined}>
                            <span className={m.cls} aria-hidden="true" />
                            {m.word}
                          </span>
                        </td>
                        <td className="pp-num">{r.ran}</td>
                        <td>{r.notRun}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
          <div className="pp-two" style={{ marginTop: "clamp(28px, 3vw, 44px)" }}>
            <div className="pp-body">
              <p>
                Read the Not run column before you read the Pass column. A03 passes here because the three injection modules
                that ran found nothing, and the pack names the one that did not run: the deeper security module is not part
                of the quick suite. A pass is never filed without saying who checked and who did not.
              </p>
              <p>{CIS_SAMPLE_TOTALS}</p>
            </div>
            <div className="pp-plate pp-plate-pad pp-term">
              <p className="pp-term-why">The signature block of the same file</p>
              <pre className="pp-out">{SIGNATURE_BLOCK}</pre>
            </div>
          </div>
        </div>
      </section>

      <section className="pp-sec" data-glow="r" aria-labelledby="sr-answers">
        <div className="pp-in">
          <h2 id="sr-answers">Three answers, never two</h2>
          <p className="pp-sec-lede">
            A control is marked pass only when a mapped module ran and found nothing. The other two answers are printed
            as plainly as the first.
          </p>
          <div className="pp-plate pp-plate-pad" style={{ marginTop: "clamp(28px, 3vw, 44px)" }}>
            <div className="pp-cols">
              <div>
                <h3><span className="pp-orb" aria-hidden="true" />Passed</h3>
                <p>At least one module mapped to the control ran, and none of them found anything.</p>
              </div>
              <div>
                <h3><span className="pp-sq" aria-hidden="true" />Found</h3>
                <p>A mapped module reported a blocking finding. The pack lists the file and line it came from.</p>
              </div>
              <div>
                <h3><span className="pp-ring" aria-hidden="true" />Not checked</h3>
                <p>No mapped module ran in this suite, or the engine has no module for the control. It is never counted as a pass.</p>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="pp-sec" data-glow="l" data-band aria-labelledby="sr-maps">
        <div className="pp-in pp-two">
          <div>
            <h2 id="sr-maps">What it maps, and what it does not</h2>
            <div className="pp-body" style={{ marginTop: 20 }}>
              <p>
                The compliance pack files findings under two frameworks: OWASP Top 10 2021 and CIS Controls v8. The
                Forensic scan&apos;s board-ready CISO report uses the same two. See <Link href="/pricing">pricing</Link> for
                what each scan includes.
              </p>
              <p>{NOT_COVERED}</p>
            </div>
          </div>
          <div className="pp-plate pp-plate-pad">
            <ul className="pp-rows" data-plain>
              {PACKS.map((p) => (
                <li key={p.flag}>
                  <span className="pp-k">{p.flag}</span>
                  <span className="pp-v">{p.what}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      <section className="pp-sec" id="run-it" data-glow="r" aria-labelledby="sr-run">
        <div className="pp-in pp-two">
          <div>
            <h2 id="sr-run">Run it on your own repository</h2>
            <p className="pp-sec-lede">
              The command line is free to run on your machine, and the pack is written locally. The same two commands
              reproduce every number on this page.
            </p>
            <div className="pp-body" style={{ marginTop: 20 }}>
              <p>
                The signature is an HMAC with a shared key, so verifying needs the same key that signed. It proves the
                file has not been edited since it was signed. It does not prove the code is secure, and a report written
                without a key says <code>unsigned</code> instead of carrying a decorative field.
              </p>
            </div>
          </div>
          <div className="pp-plate pp-plate-pad">
            <ol className="pp-steps">
              {RUN_IT.map((s) => (
                <li key={s.b}>
                  <b>{s.b}</b>
                  <p>{s.p}</p>
                  <code className="pp-cmdline">{s.cmd}</code>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </section>

      <section className="pp-sec" data-glow="l" data-band aria-labelledby="sr-faq">
        <div className="pp-in pp-two">
          <div>
            <h2 id="sr-faq">Questions auditors ask first</h2>
            <p className="pp-sec-lede">Verification rules, framework scope, and offline execution. See <Link href="/enterprise" className="pp-link">Enterprise</Link> or <Link href="/packs" className="pp-link">Audit Packs</Link> for org-wide rollout.</p>
          </div>
          <div className="pp-plate pp-plate-pad">
            <ul className="pp-rows">{SIGNED_REPORTS_FAQ.map((item) => <li key={item.q}><span className="pp-k">{item.q}</span><span className="pp-v">{item.a}</span></li>)}</ul>
          </div>
        </div>
      </section>

      <section className="pp-close" aria-labelledby="sr-close">
        <div className="pp-hero-art" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/images/home/hero-1800.webp" alt="" width={1800} height={1007} loading="lazy" decoding="async" />
        </div>
        <div className="pp-hero-scrim" aria-hidden="true" />
        <div className="pp-in pp-close-in">
          <h2 id="sr-close">Hand your auditor a file they can check</h2>
          <div className="pp-acts">
            <Link className="btn-primary pp-btn" href="/quickstart">Run your first scan</Link>
            <Link className="btn-secondary pp-btn" href="/trust">Read how we handle your code</Link>
          </div>
        </div>
      </section>
    </main>
  );
}
