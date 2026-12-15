"use client";

import { useState } from "react";
import Link from "next/link";
import precision from "../../data/precision.json";
import fakeFix from "../HeroFakeFixSample.json";
import { CLI_QUICK_COMMAND } from "../../lib/distribution";
import { moduleLabel } from "../../lib/module-label";
import { CHECKS, CORPUS_SIZE, MEASURED_ON, NOT_CHECKED, QUICK_CHECKS, SCAN_SECONDS, proof, ticked } from "./home-data";

const VIEWS = [
  { id: "pr", label: "1. PR Gate & Code Proof", url: "gatetest.io/pr/gate-verdict" },
  { id: "corpus", label: "2. Public Corpus Proof Board", url: "gatetest.io/precision" },
  { id: "mcp", label: "3. Local IDE & MCP", url: "gatetest.io/mcp" },
  { id: "signed", label: "4. Signed Evidence Pack", url: "gatetest.io/product/signed-reports" },
] as const;

const FEATURED_REPOS = ["express", "flask", "fastify", "gin", "laravel", "zod", "django", "NodeGoat"] as const;
const CORPUS_CARDS = FEATURED_REPOS.map((name) => precision.repos.find((r) => r.name === name)).filter((r): r is (typeof precision.repos)[number] => Boolean(r));

const PLATFORM_LINKS = [
  ["/no-slop", "Fake-Fix Gate", "Blocks skipped tests & empty catches"],
  ["/mcp", "Local MCP Server", "Verify AI diffs inside your editor"],
  ["/wp", "WordPress Health", "Live-URL probe & plugin CVE scan"],
  ["/packs", "Audit Packs", "Targeted compliance & M&A packs"],
  ["/modules", "Module Catalogue", "Deterministic rules across stacks"],
  ["/enterprise", "Enterprise Offline", "Zero-egress --offline deployment"],
] as const;

/** Interactive glossy product-screen showcase backed 100% by home-data.ts, precision.json & HeroFakeFixSample.json. */
export function HomeProductShowcase() {
  const [view, setView] = useState(0);
  const [findingIdx, setFindingIdx] = useState(0);
  const [repoIdx, setRepoIdx] = useState(0);

  const isFakeFix = findingIdx === proof.findings.length;
  const active = proof.findings[findingIdx] ?? proof.findings[0];
  const activeRepo = CORPUS_CARDS[repoIdx] ?? CORPUS_CARDS[0];
  const activeRepoDir = activeRepo.url.replace(/\.git$/, "").split("/").pop() ?? activeRepo.name;
  const activeRepoCmd = `git clone ${activeRepo.url} && cd ${activeRepoDir} && git checkout ${activeRepo.sha.slice(0, 7)} && ${CLI_QUICK_COMMAND} --offline`;

  return (
    <section id="product-ui" className="hm-section hfl-showcase" aria-labelledby="hfl-ui-h">
      <div className="hm-in">
        <div className="hfl-head">
          <div>
            <span className="hfl-eyebrow">Live GateTest Product Interface</span>
            <h2 id="hfl-ui-h" className="hm-h2 hm-h2-wide">Inspect the exact evidence teams review before every merge.</h2>
          </div>
          <p className="hm-lede">Switch across four real GateTest workflows below — from pinned blocking lines and fake-fix diff output to our public third-party corpus, local MCP loop, and signed compliance packs.</p>
        </div>

        <div className="hfl-stage">
          <div className="hm-plate hfl-window">
            <div className="hfl-chrome">
              <div className="hfl-dots" aria-hidden="true"><i data-finding /><i /><i /></div>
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
              {view === 0 && (
                <>
                  <div className="hfl-panel-top">
                    <div>
                      <h3>{isFakeFix ? "Captured fake-fix detector diff run" : proof.target.repo.replace("https://github.com/", "")}</h3>
                      <p className="hfl-mono">
                        {isFakeFix
                          ? `${fakeFix.command} · deterministic diff pattern engine`
                          : `commit ${proof.target.commit} · ${proof.scan.files} files · ${SCAN_SECONDS} s · ${proof.scan.blockingLine}`}
                      </p>
                    </div>
                    <span className="hfl-pill hfl-pill-found" data-finding>
                      <i className="hm-found-mark" aria-hidden="true" />
                      {isFakeFix ? "FAKE FIX FLAGGED" : "BLOCKED"}
                    </span>
                  </div>

                  <div className="hfl-subtabs" role="group" aria-label="Measured findings">
                    {proof.findings.map((item, idx) => (
                      <button key={`${item.ruleId}-${item.line}`} type="button" aria-pressed={findingIdx === idx} className="hfl-subtab min-h-11" data-finding={findingIdx === idx ? "" : undefined} onClick={() => setFindingIdx(idx)}>
                        {item.ruleId}
                      </button>
                    ))}
                    <button type="button" aria-pressed={isFakeFix} className="hfl-subtab min-h-11" data-finding={isFakeFix ? "" : undefined} onClick={() => setFindingIdx(proof.findings.length)}>
                      fake-fix:diff-sample
                    </button>
                  </div>

                  <div className="hfl-split">
                    <div className="hfl-codebox">
                      <div className="hfl-codehead">
                        <span>{isFakeFix ? fakeFix.command : `${active.file}:${active.line}`}</span>
                        <span>{isFakeFix ? "Fake-Fix Detector" : moduleLabel(active.module)}</span>
                      </div>
                      {isFakeFix ? (
                        <div className="hfl-code-lines">
                          {fakeFix.findings.map((f) => (
                            <div key={`${f.ruleId}-${f.line}`} className="hfl-code-line" data-finding>
                              <b>{f.file}:{f.line}</b> · <code>{f.ruleId}</code> — {f.message}
                            </div>
                          ))}
                          <p className="hfl-finding-msg">The fake-fix detector reads git diffs directly with zero API key required, flagging empty catches and weakened test assertions before review.</p>
                        </div>
                      ) : (
                        <>
                          {findingIdx === 0 && (
                            <pre className="hfl-code-excerpt" aria-label="Captured source excerpt">
                              {proof.ssrfExcerpt.lines.map((ln) => (
                                <span key={ln.n} className="hfl-cl" data-finding={ln.n === proof.ssrfExcerpt.line ? "" : undefined}>
                                  <i>{ln.n}</i>{ln.code}
                                </span>
                              ))}
                            </pre>
                          )}
                          <p className="hfl-finding-title">{ticked(active.title)}</p>
                          <p className="hfl-finding-msg">{ticked(active.message)}</p>
                          {active.fix && <div className="hfl-fix-note"><strong>Remediation guidance</strong><p>{ticked(active.fix)}</p></div>}
                        </>
                      )}
                    </div>

                    <div className="hfl-side">
                      <div className="hfl-kv">
                        <div><span>Rule ID</span><strong>{isFakeFix ? fakeFix.findings[0].ruleId : active.ruleId}</strong></div>
                        <div><span>Location</span><strong>{isFakeFix ? `${fakeFix.findings[0].file}:${fakeFix.findings[0].line}` : `${active.file}:${active.line}`}</strong></div>
                        <div><span>Suite run</span><strong>{QUICK_CHECKS} quick / {CHECKS} total</strong></div>
                        <div><span>Not checked</span><strong>{moduleLabel(NOT_CHECKED.module)} (named)</strong></div>
                      </div>
                      <div className="hfl-actions">
                        <Link className="btn-cta hm-btn min-h-11" href="/playground">Run a live scan</Link>
                        <Link className="btn-secondary hm-btn min-h-11" href="/no-slop">Fake-Fix Gate</Link>
                      </div>
                    </div>
                  </div>
                </>
              )}

              {view === 1 && (
                <>
                  <div className="hfl-panel-top">
                    <div>
                      <h3>Public third-party precision board ({CORPUS_SIZE} pinned repositories)</h3>
                      <p className="hfl-mono">Measured {MEASURED_ON} · real third-party repositories we do not control</p>
                    </div>
                    <span className="hfl-pill hfl-pill-pass">
                      <i className="hm-orb" aria-hidden="true" />
                      REPRODUCIBLE
                    </span>
                  </div>

                  <div className="hfl-oss-grid" role="group" aria-label="Pinned public third-party repositories">
                    {CORPUS_CARDS.map((repo, idx) => {
                      const hasBlock = repo.blocking > 0;
                      return (
                        <button
                          key={repo.name}
                          type="button"
                          aria-pressed={repoIdx === idx}
                          className="hfl-oss-card"
                          data-finding={hasBlock ? "" : undefined}
                          onClick={() => setRepoIdx(idx)}
                        >
                          <span className="hfl-oss-top">
                            <strong>{repo.name}</strong>
                            <code>{repo.sha.slice(0, 7)}</code>
                          </span>
                          <span className="hfl-oss-stat">{hasBlock ? `${repo.blocking} blocking` : "Clean pass"}</span>
                          <span className="hfl-oss-note">{"floor" in repo ? "Recall floor verified" : hasBlock ? "Tracked blocking ceiling" : "Zero blocking alarms"}</span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="hfl-oss-drawer">
                    <div>
                      <strong>{activeRepo.name} @ {activeRepo.sha.slice(0, 7)}</strong>
                      <p>{activeRepo.why}</p>
                      <pre className="hfl-pre">{activeRepoCmd}</pre>
                    </div>
                    <div className="hfl-actions">
                      <Link className="btn-cta hm-btn min-h-11" href="/precision">Inspect all {CORPUS_SIZE} repos</Link>
                      <Link className="btn-secondary hm-btn min-h-11" href="/modules">Browse {CHECKS} modules</Link>
                    </div>
                  </div>
                </>
              )}

              {view === 2 && (
                <>
                  <div className="hfl-panel-top">
                    <div>
                      <h3>Local MCP verification inside your coding editor</h3>
                      <p className="hfl-mono">stdio transport · works with --offline · brings your own AI key</p>
                    </div>
                    <span className="hfl-pill hfl-pill-pass"><i className="hm-orb" aria-hidden="true" />LOCAL STDIO</span>
                  </div>
                  <div className="hfl-split">
                    <div className="hfl-codebox">
                      <div className="hfl-codehead"><span>Editor pre-commit loop</span><span>Zero source upload</span></div>
                      <p className="hfl-finding-title">Run the same {CHECKS}-module deterministic engine before a pull request ever opens.</p>
                      <p className="hfl-finding-msg">AI coding assistants verify diffs locally for skipped tests, swallowed assertions, weakened auth guards, and security sinks before pushing to shared branches.</p>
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
                </>
              )}

              {view === 3 && (
                <>
                  <div className="hfl-panel-top">
                    <div>
                      <h3>Signed reports, compliance packs &amp; offline verification</h3>
                      <p className="hfl-mono">GATETEST_REPORT_SIGNING_KEY · gatetest verify-report · --compliance</p>
                    </div>
                    <span className="hfl-pill hfl-pill-pass"><i className="hm-orb" aria-hidden="true" />VERIFIABLE</span>
                  </div>
                  <div className="hfl-split">
                    <div className="hfl-codebox">
                      <div className="hfl-codehead"><span>Tamper-evident provenance</span><span>Auditor ready</span></div>
                      <p className="hfl-finding-title">Every JSON report records what ran, what did not run, and a signed digest over its findings.</p>
                      <p className="hfl-finding-msg">Run with --compliance to file findings under OWASP Top 10 and CIS Controls v8, and verify any report offline with gatetest verify-report.</p>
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
                </>
              )}
            </div>
          </div>
        </div>

        <nav className="hfl-stack-bar" aria-label="Explore GateTest platform capabilities">
          {PLATFORM_LINKS.map(([href, label, desc]) => (
            <Link key={href} href={href} className="hm-plate hfl-stack-card">
              <strong>{label}</strong>
              <span>{desc}</span>
            </Link>
          ))}
        </nav>
      </div>
    </section>
  );
}
