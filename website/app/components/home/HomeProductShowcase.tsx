"use client";

import { useState } from "react";
import Link from "next/link";
import {
  CHECKS,
  CORPUS_SIZE,
  MEASURED_ON,
  NOT_CHECKED,
  QUICK_CHECKS,
  REPRODUCE_ONE_LINE,
  SCAN_SECONDS,
  proof,
  ticked,
} from "./home-data";

const VIEWS = [
  { id: "pr", label: "1. PR Gate Findings", url: "gatetest.io/pr/gate-verdict" },
  { id: "corpus", label: "2. Public Corpus Proof", url: "gatetest.io/precision" },
  { id: "mcp", label: "3. Local IDE & MCP", url: "gatetest.io/mcp" },
  { id: "signed", label: "4. Signed Evidence Pack", url: "gatetest.io/product/signed-reports" },
] as const;

/**
 * Interactive glossy product-screen showcase placed immediately below the proof
 * bar. Every count, finding, path, and command is imported from home-data.ts
 * (backed by data/home-proof.json, site-stats.json, and precision.json) so no
 * figure or finding is typed by hand.
 */
export function HomeProductShowcase() {
  const [view, setView] = useState(0);
  const [findingIdx, setFindingIdx] = useState(0);
  const findings = proof.findings;
  const active = findings[findingIdx] ?? findings[0];

  return (
    <section id="product-ui" className="hm-section hfl-showcase" aria-labelledby="hfl-ui-h">
      <div className="hm-in">
        <div className="hfl-head">
          <div>
            <span className="hfl-eyebrow">Live GateTest Product Interface</span>
            <h2 id="hfl-ui-h" className="hm-h2 hm-h2-wide">
              See the exact evidence teams inspect on every merge.
            </h2>
          </div>
          <p className="hm-lede">
            Switch across four real GateTest workflows below — from pinned blocking findings on real third-party code to local MCP checks and verifiable compliance packs.
          </p>
        </div>

        <div className="hm-plate hfl-window">
          <div className="hfl-chrome">
            <div className="hfl-dots" aria-hidden="true"><i /><i /><i /></div>
            <div className="hfl-tabs" role="tablist" aria-label="GateTest product views">
              {VIEWS.map((v, idx) => (
                <button
                  key={v.id}
                  type="button"
                  role="tab"
                  aria-selected={view === idx}
                  className="hfl-tab min-h-11"
                  onClick={() => setView(idx)}
                >
                  {v.label}
                </button>
              ))}
            </div>
            <code className="hfl-url">{VIEWS[view].url}</code>
          </div>

          <div className="hfl-body">
            {view === 0 && (
              <div className="hfl-panel">
                <div className="hfl-panel-top">
                  <div>
                    <h3>{proof.target.repo.replace("https://github.com/", "")}</h3>
                    <p className="hfl-mono">
                      commit {proof.target.commit} · {proof.scan.files} files · {SCAN_SECONDS} s · {proof.scan.blockingLine}
                    </p>
                  </div>
                  <span className="hfl-pill hfl-pill-found" data-finding>
                    <i className="hm-found-mark" aria-hidden="true" />
                    BLOCKED
                  </span>
                </div>

                <div className="hfl-subtabs" role="group" aria-label="Measured findings">
                  {findings.map((item, idx) => (
                    <button
                      key={`${item.ruleId}-${item.line}`}
                      type="button"
                      aria-pressed={findingIdx === idx}
                      className="hfl-subtab min-h-11"
                      onClick={() => setFindingIdx(idx)}
                    >
                      {item.ruleId}
                    </button>
                  ))}
                </div>

                <div className="hfl-split">
                  <div className="hfl-codebox">
                    <div className="hfl-codehead">
                      <span>{active.file}:{active.line}</span>
                      <span>{active.module}</span>
                    </div>
                    <p className="hfl-finding-title">{ticked(active.title)}</p>
                    <p className="hfl-finding-msg">{ticked(active.message)}</p>
                    {active.fix && (
                      <div className="hfl-fix-note">
                        <strong>Remediation guidance</strong>
                        <p>{ticked(active.fix)}</p>
                      </div>
                    )}
                  </div>

                  <div className="hfl-side">
                    <div className="hfl-kv">
                      <div><span>Rule ID</span><strong>{active.ruleId}</strong></div>
                      <div><span>Location</span><strong>{active.file}:{active.line}</strong></div>
                      <div><span>Suite run</span><strong>{QUICK_CHECKS} quick / {CHECKS} total</strong></div>
                      <div><span>Not checked</span><strong>{NOT_CHECKED.module} (named)</strong></div>
                    </div>
                    <div className="hfl-actions">
                      <Link className="btn-cta hm-btn min-h-11" href="/playground">Run a live scan</Link>
                      <Link className="btn-secondary hm-btn min-h-11" href="/no-slop">Fake-Fix Gate</Link>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {view === 1 && (
              <div className="hfl-panel">
                <div className="hfl-panel-top">
                  <div>
                    <h3>Measured on {CORPUS_SIZE} pinned third-party repositories</h3>
                    <p className="hfl-mono">Measured {MEASURED_ON} · median {SCAN_SECONDS} s across {proof.scan.files} files</p>
                  </div>
                  <span className="hfl-pill hfl-pill-pass">
                    <i className="hm-orb" aria-hidden="true" />
                    REPRODUCIBLE
                  </span>
                </div>
                <div className="hfl-split">
                  <div className="hfl-codebox">
                    <div className="hfl-codehead"><span>Repeat this exact run locally</span><span>CLI</span></div>
                    <pre className="hfl-pre">{REPRODUCE_ONE_LINE}</pre>
                    <p className="hfl-finding-msg">
                      Every check reports passed, found, or not checked. Checks that cannot run are named explicitly — never silently waved through as a pass.
                    </p>
                  </div>
                  <div className="hfl-side">
                    <div className="hfl-kv">
                      <div><span>Total checks</span><strong>{CHECKS} modules</strong></div>
                      <div><span>Quick suite</span><strong>{QUICK_CHECKS} modules</strong></div>
                      <div><span>Corpus size</span><strong>{CORPUS_SIZE} pinned repos</strong></div>
                      <div><span>Median speed</span><strong>{SCAN_SECONDS} s</strong></div>
                    </div>
                    <div className="hfl-actions">
                      <Link className="btn-cta hm-btn min-h-11" href="/precision">Inspect precision</Link>
                      <Link className="btn-secondary hm-btn min-h-11" href="/modules">Browse all {CHECKS} modules</Link>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {view === 2 && (
              <div className="hfl-panel">
                <div className="hfl-panel-top">
                  <div>
                    <h3>Local MCP verification inside your coding editor</h3>
                    <p className="hfl-mono">stdio transport · works with --offline · brings your own AI key</p>
                  </div>
                  <span className="hfl-pill hfl-pill-pass">
                    <i className="hm-orb" aria-hidden="true" />
                    LOCAL STDIO
                  </span>
                </div>
                <div className="hfl-split">
                  <div className="hfl-codebox">
                    <div className="hfl-codehead"><span>Editor pre-commit loop</span><span>Zero upload</span></div>
                    <p className="hfl-finding-title">Run the same {CHECKS}-module deterministic engine before a pull request ever opens.</p>
                    <p className="hfl-finding-msg">
                      AI coding assistants verify diffs locally for skipped tests, swallowed assertions, weakened auth guards, and security sinks before pushing to your repository.
                    </p>
                  </div>
                  <div className="hfl-side">
                    <div className="hfl-kv">
                      <div><span>Offline mode</span><strong>gatetest --offline</strong></div>
                      <div><span>AI spend</span><strong>Your own key</strong></div>
                      <div><span>Diff gating</span><strong>New issues only</strong></div>
                      <div><span>Unchecked files</span><strong>Always named</strong></div>
                    </div>
                    <div className="hfl-actions">
                      <Link className="btn-cta hm-btn min-h-11" href="/mcp">See MCP Server</Link>
                      <Link className="btn-secondary hm-btn min-h-11" href="/integrations">All integrations</Link>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {view === 3 && (
              <div className="hfl-panel">
                <div className="hfl-panel-top">
                  <div>
                    <h3>Signed reports, compliance packs &amp; offline verification</h3>
                    <p className="hfl-mono">GATETEST_REPORT_SIGNING_KEY · gatetest verify-report · --compliance</p>
                  </div>
                  <span className="hfl-pill hfl-pill-pass">
                    <i className="hm-orb" aria-hidden="true" />
                    VERIFIABLE
                  </span>
                </div>
                <div className="hfl-split">
                  <div className="hfl-codebox">
                    <div className="hfl-codehead"><span>Tamper-evident provenance</span><span>Auditor ready</span></div>
                    <p className="hfl-finding-title">Every JSON report records what ran, what did not run, and a signed digest over its findings.</p>
                    <p className="hfl-finding-msg">
                      Run with <code>--compliance</code> to file findings under OWASP Top 10 and CIS Controls v8, and verify any report offline with <code>gatetest verify-report</code>.
                    </p>
                  </div>
                  <div className="hfl-side">
                    <div className="hfl-kv">
                      <div><span>Verification</span><strong>verify-report CLI</strong></div>
                      <div><span>Frameworks</span><strong>OWASP &amp; CIS v8</strong></div>
                      <div><span>Org coverage</span><strong>Org-flat licensing</strong></div>
                      <div><span>Three-state</span><strong>Zero silent skips</strong></div>
                    </div>
                    <div className="hfl-actions">
                      <Link className="btn-cta hm-btn min-h-11" href="/product/signed-reports">Signed Reports</Link>
                      <Link className="btn-secondary hm-btn min-h-11" href="/enterprise">Enterprise</Link>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
