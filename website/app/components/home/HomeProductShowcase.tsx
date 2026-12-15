"use client";

import { useState } from "react";
import Link from "next/link";
import { CHECKS, CORPUS_SIZE, MEASURED_ON, NOT_CHECKED, QUICK_CHECKS, REPRODUCE_ONE_LINE, SCAN_SECONDS, proof, ticked } from "./home-data";

const VIEWS = [
  { id: "pr", label: "1. PR Gate Findings", url: "gatetest.io/pr/gate-verdict" },
  { id: "corpus", label: "2. Public Corpus Proof", url: "gatetest.io/precision" },
  { id: "mcp", label: "3. Local IDE & MCP", url: "gatetest.io/mcp" },
  { id: "signed", label: "4. Signed Evidence Pack", url: "gatetest.io/product/signed-reports" },
] as const;

/** Interactive glossy product-screen showcase backed 100% by home-data.ts. */
export function HomeProductShowcase() {
  const [view, setView] = useState(0);
  const [findingIdx, setFindingIdx] = useState(0);
  const active = proof.findings[findingIdx] ?? proof.findings[0];

  const panels = [
    {
      title: proof.target.repo.replace("https://github.com/", ""),
      sub: `commit ${proof.target.commit} · ${proof.scan.files} files · ${SCAN_SECONDS} s · ${proof.scan.blockingLine}`,
      found: true,
      pill: "BLOCKED",
      headL: `${active.file}:${active.line}`,
      headR: active.module,
      headline: ticked(active.title),
      body: ticked(active.message),
      fix: active.fix,
      pre: null as string | null,
      kv: [["Rule ID", active.ruleId], ["Location", `${active.file}:${active.line}`], ["Suite run", `${QUICK_CHECKS} quick / ${CHECKS} total`], ["Not checked", `${NOT_CHECKED.module} (named)`]],
      cta1: ["/playground", "Run a live scan"],
      cta2: ["/no-slop", "Fake-Fix Gate"],
    },
    {
      title: `Measured on ${CORPUS_SIZE} pinned third-party repositories`,
      sub: `Measured ${MEASURED_ON} · median ${SCAN_SECONDS} s across ${proof.scan.files} files`,
      found: false,
      pill: "REPRODUCIBLE",
      headL: "Repeat this exact run locally",
      headR: "CLI",
      headline: null,
      body: "Every check reports passed, found, or not checked. Checks that cannot run are named explicitly — never silently waved through as a pass.",
      fix: null,
      pre: REPRODUCE_ONE_LINE,
      kv: [["Total checks", `${CHECKS} modules`], ["Quick suite", `${QUICK_CHECKS} modules`], ["Corpus size", `${CORPUS_SIZE} pinned repos`], ["Median speed", `${SCAN_SECONDS} s`]],
      cta1: ["/precision", "Inspect precision"],
      cta2: ["/modules", `Browse all ${CHECKS} modules`],
    },
    {
      title: "Local MCP verification inside your coding editor",
      sub: "stdio transport · works with --offline · brings your own AI key",
      found: false,
      pill: "LOCAL STDIO",
      headL: "Editor pre-commit loop",
      headR: "Zero upload",
      headline: `Run the same ${CHECKS}-module deterministic engine before a pull request ever opens.`,
      body: "AI coding assistants verify diffs locally for skipped tests, swallowed assertions, weakened auth guards, and security sinks before pushing.",
      fix: null,
      pre: null,
      kv: [["Offline mode", "gatetest --offline"], ["AI spend", "Your own key"], ["Diff gating", "New issues only"], ["Unchecked files", "Always named"]],
      cta1: ["/mcp", "See MCP Server"],
      cta2: ["/integrations", "All integrations"],
    },
    {
      title: "Signed reports, compliance packs & offline verification",
      sub: "GATETEST_REPORT_SIGNING_KEY · gatetest verify-report · --compliance",
      found: false,
      pill: "VERIFIABLE",
      headL: "Tamper-evident provenance",
      headR: "Auditor ready",
      headline: "Every JSON report records what ran, what did not run, and a signed digest over its findings.",
      body: "Run with --compliance to file findings under OWASP Top 10 and CIS Controls v8, and verify any report offline with gatetest verify-report.",
      fix: null,
      pre: null,
      kv: [["Verification", "verify-report CLI"], ["Frameworks", "OWASP & CIS v8"], ["Org coverage", "Org-flat licensing"], ["Three-state", "Zero silent skips"]],
      cta1: ["/product/signed-reports", "Signed Reports"],
      cta2: ["/enterprise", "Enterprise"],
    },
  ];
  const cur = panels[view];

  return (
    <section id="product-ui" className="hm-section hfl-showcase" aria-labelledby="hfl-ui-h">
      <div className="hm-in">
        <div className="hfl-head">
          <div>
            <span className="hfl-eyebrow">Live GateTest Product Interface</span>
            <h2 id="hfl-ui-h" className="hm-h2 hm-h2-wide">See the exact evidence teams inspect on every merge.</h2>
          </div>
          <p className="hm-lede">Switch across four real GateTest workflows below — from pinned blocking findings on real third-party code to local MCP checks and verifiable compliance packs.</p>
        </div>

        <div className="hm-plate hfl-window">
          <div className="hfl-chrome">
            <div className="hfl-dots" aria-hidden="true"><i /><i /><i /></div>
            <div className="hfl-tabs" role="tablist" aria-label="GateTest product views">
              {VIEWS.map((v, idx) => (
                <button key={v.id} type="button" role="tab" aria-selected={view === idx} className="hfl-tab min-h-11" onClick={() => setView(idx)}>
                  {v.label}
                </button>
              ))}
            </div>
            <code className="hfl-url">{VIEWS[view].url}</code>
          </div>

          <div className="hfl-body">
            <div className="hfl-panel-top">
              <div>
                <h3>{cur.title}</h3>
                <p className="hfl-mono">{cur.sub}</p>
              </div>
              <span className={cur.found ? "hfl-pill hfl-pill-found" : "hfl-pill hfl-pill-pass"} data-finding={cur.found ? "" : undefined}>
                <i className={cur.found ? "hm-found-mark" : "hm-orb"} aria-hidden="true" />
                {cur.pill}
              </span>
            </div>

            {view === 0 && (
              <div className="hfl-subtabs" role="group" aria-label="Measured findings">
                {proof.findings.map((item, idx) => (
                  <button key={`${item.ruleId}-${item.line}`} type="button" aria-pressed={findingIdx === idx} className="hfl-subtab min-h-11" onClick={() => setFindingIdx(idx)}>
                    {item.ruleId}
                  </button>
                ))}
              </div>
            )}

            <div className="hfl-split">
              <div className="hfl-codebox">
                <div className="hfl-codehead"><span>{cur.headL}</span><span>{cur.headR}</span></div>
                {cur.pre && <pre className="hfl-pre">{cur.pre}</pre>}
                {cur.headline && <p className="hfl-finding-title">{cur.headline}</p>}
                <p className="hfl-finding-msg">{cur.body}</p>
                {cur.fix && <div className="hfl-fix-note"><strong>Remediation guidance</strong><p>{ticked(cur.fix)}</p></div>}
              </div>

              <div className="hfl-side">
                <div className="hfl-kv">
                  {cur.kv.map(([k, v]) => <div key={k}><span>{k}</span><strong>{v}</strong></div>)}
                </div>
                <div className="hfl-actions">
                  <Link className="btn-cta hm-btn min-h-11" href={cur.cta1[0]}>{cur.cta1[1]}</Link>
                  <Link className="btn-secondary hm-btn min-h-11" href={cur.cta2[0]}>{cur.cta2[1]}</Link>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
