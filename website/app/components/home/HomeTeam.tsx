import Link from "next/link";
import { HomeCopy } from "./HomeCopy";
import { proof, ticked } from "./home-data";
import { CLI_QUICK_COMMAND } from "../../lib/distribution";
import { TOOL_COUNT } from "../../mcp/tools-data";

/**
 * "Wherever you are, you are on the team": three ways in, each with one real
 * artifact. Nothing here is invented.
 *   - First scan: the site's one npx command (lib/distribution) and the
 *     verdict line and first finding from data/home-proof.json.
 *   - Advanced: flags and files the CLI really has (bin/gatetest.js help:
 *     --diff, verify-report; .gatetest.json and .gatetestignore per CLAUDE.md),
 *     and the MCP tool count from mcp/tools-data.
 *   - Enterprise: org-flat Continuous and No-Slop (CLAUDE.md pricing table),
 *     `--compliance` (bin/gatetest.js help) and the CISO report mapping
 *     (lib/ciso-report-generator.js: OWASP and CIS Controls v8).
 * No logo, testimonial, customer count, price, SSO, SLA or SOC 2 claim.
 */
export function HomeTeam() {
  const first = proof.findings[0];
  return (
    <section id="team" className="hm-section hm-team" aria-labelledby="hm-team-h">
      <div className="hm-in">
        <h2 id="hm-team-h" className="hm-h2 hm-h2-wide">Wherever you are, you are on the team.</h2>
        <p className="hm-lede">Your first scan, a team gate, or a whole organisation: start at your own step. Each one is real, and you can run it today.</p>
        <ul className="hm-team-grid">
          <li className="hm-plate hm-team-card">
            <h3>Your first scan</h3>
            <p>One command, no account, nothing to install first.</p>
            <div className="hm-team-art">
              <HomeCopy text={CLI_QUICK_COMMAND} label="the scan command" />
              <code className="hm-team-cmd"><b aria-hidden="true">$</b> {CLI_QUICK_COMMAND}</code>
              <p className="hm-team-out" data-finding>
                <i className="hm-found-mark" aria-hidden="true" />
                <span>{proof.scan.blockingLine}</span>
              </p>
              <p className="hm-team-find"><b>{ticked(first.title)}</b><code>{first.file}:{first.line}</code></p>
              <small>Real output: OWASP NodeGoat at {proof.target.commit}, GateTest {proof.engineVersion}.</small>
            </div>
            <Link className="hm-prod-cta" href="/playground">Scan a repo free</Link>
          </li>
          <li className="hm-plate hm-team-card">
            <h3>Your team gate</h3>
            <p>Tune it, wire it into your editor, and prove what it did.</p>
            <dl className="hm-team-art hm-team-dl">
              <div><dt><code>.gatetest.json</code></dt><dd>Module settings and severity, kept in the repository.</dd></div>
              <div><dt><code>.gatetestignore</code></dt><dd>Silence one rule in one path: <code>module:rule@glob</code>.</dd></div>
              <div><dt><code>--diff</code></dt><dd>Scan only the files a change touched.</dd></div>
              <div><dt>MCP server</dt><dd>{TOOL_COUNT} tools for your AI editor, free on your machine.</dd></div>
              <div><dt><code>verify-report</code></dt><dd>Check a signed report&apos;s signature and findings digest.</dd></div>
            </dl>
            <Link className="hm-prod-cta" href="/developers">Read the developer guide</Link>
          </li>
          <li className="hm-plate hm-team-card">
            <h3>Your organisation</h3>
            <p>One gate across every repository, with evidence an auditor can check.</p>
            <dl className="hm-team-art hm-team-dl">
              <div><dt>Org-flat by design</dt><dd>Continuous and the No-Slop Gate cover every repository under one owner, not per seat.</dd></div>
              <div><dt>Compliance pack</dt><dd><code>gatetest --compliance</code> files findings under OWASP Top 10 and CIS Controls v8.</dd></div>
              <div><dt>Forensic report</dt><dd>A board-ready report with the same OWASP and CIS mapping.</dd></div>
              <div><dt>A person to talk to</dt><dd>Enterprise terms are agreed with us directly.</dd></div>
            </dl>
            <Link className="hm-prod-cta" href="/enterprise">See what Enterprise includes</Link>
          </li>
        </ul>
      </div>
    </section>
  );
}
