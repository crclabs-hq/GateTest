"use client";

import { useState } from "react";
import Link from "next/link";
import { HardwareLoop } from "../visual/HardwareLoop";
import { CHECKS, QUICK_CHECKS, SCAN_SECONDS, proof } from "./home-data";
import { TOOL_COUNT } from "../../mcp/tools-data";
import { CLI_QUICK_COMMAND } from "../../lib/distribution";

const LOOP_ASSETS = {
  microvm: { src: "/hero/microvm-chamber-loop.mp4", poster: "/hero/microvm-chamber-poster.jpg" },
  seal: { src: "/hero/ed25519-seal-loop.mp4", poster: "/hero/ed25519-seal-poster.jpg" },
  appliance: { src: "/hero/sovereign-appliance-loop.mp4", poster: "/hero/sovereign-appliance-poster.jpg" },
} as const;

const PIPE_STAGES = [
  { id: "01", name: "Detect", title: "Deterministic AST & diff analysis", desc: "Runs across changed files with zero silent skips and exact file:line locations.", cmd: `$ ${CLI_QUICK_COMMAND} --diff\n[gate] Reading changed tree · ${QUICK_CHECKS} quick / ${CHECKS} total modules\n[gate] Every unparsed or skipped check is recorded as NOT CHECKED` },
  { id: "02", name: "Screen", title: "Fake-Fix & symptom-patch screen", desc: "Flags skipped tests, weakened assertions, and empty catch blocks before review.", cmd: `$ ${CLI_QUICK_COMMAND} --diff --offline\n[screen] Checking test assertions, skip markers, and catch handlers\n[screen] Deterministic diff engine — zero API key required` },
  { id: "03", name: "Verify", title: "Scoped remediation & regression checks", desc: "Applies scoped patches locally and re-runs deterministic checks before commit (hosted Scan + Fix opens pull requests).", cmd: "$ gatetest fix --apply\n[verify] Applying scoped patch on disk + re-running deterministic checks\n[verify] Comparing before/after verdict across every touched file" },
  { id: "04", name: "Sign", title: "Signed JSON report & offline proof", desc: "Signs findings with your key so auditors verify integrity anywhere with verify-report.", cmd: "$ GATETEST_REPORT_SIGNING_KEY=... gatetest --json > report.json\n$ gatetest verify-report report.json\n[verify-report] Signature valid · findings digest intact" },
] as const;

const VAULT_TABS = [
  { id: "signed", label: "Signed Report", sub: "verify-report", title: "Cryptographic merge receipts", body: "Every JSON report records what ran, what did not run, and a signed digest verified offline with gatetest verify-report.", cmd: "gatetest verify-report report.json", href: "/product/signed-reports", cta: "See Signed Reports" },
  { id: "compliance", label: "OWASP & CIS", sub: "--compliance", title: "Audit-ready compliance mapping", body: "Run with --compliance to file every finding under OWASP Top 10 and CIS Controls v8 with full underlying scan provenance.", cmd: "gatetest --compliance --offline", href: "/enterprise", cta: "Explore Compliance" },
  { id: "packs", label: "Audit Packs", sub: "Zero-egress", title: "Zero-egress offline audit packs", body: "Purpose-built packs for Cloud IaC, Polyglot AppSec, AI risk dossiers, WordPress certification, and M&A technical due diligence.", cmd: "gatetest audit --list", href: "/packs", cta: "Browse Audit Packs" },
  { id: "sbom", label: "M&A & SBOM", sub: "CycloneDX", title: "Due diligence & license paths", body: "Transitive copyleft license paths, CycloneDX SBOM & AIBOM attribution, legal data-room manifests, and executive board briefs.", cmd: "gatetest audit tech-dd-license .", href: "/product#org-plans", cta: "Inspect M&A Packs" },
] as const;

const TOPOLOGIES = [
  { id: "cloud", k: "Topology 01", name: "Managed Cloud Gate", sub: "Zero-setup GitHub App & hosted dashboard", spec: [["Deployment", "Hosted SaaS + GitHub App"], ["Setup time", "Under a minute"], ["Scope", "Every push & PR across org"], ["Output", "PR checks, SARIF, signed JSON"]] },
  { id: "ci", k: "Topology 02", name: "Self-Hosted CI & Local MCP", sub: "Runs in your own runners & coding editors", spec: [["Deployment", "CLI + local stdio MCP"], ["Network", "Zero upload with --offline"], ["Editor tools", `${TOOL_COUNT} MCP tools locally`], ["AI spend", "Bring your own key"]] },
  { id: "appliance", k: "Topology 03", name: "Sovereign Offline Appliance", sub: "Air-gapped inside your VPC or bare metal", spec: [["Deployment", "Dedicated on-premise estate"], ["Egress", "Zero outbound traffic"], ["Evidence", "Signed merge attestations"], ["Licensing", "Org-flat per deployment"]] },
] as const;

const BLUEPRINTS = [
  { id: "eng", role: "Engineering & AI Teams", sub: "Fast PR gating + local MCP", headline: "Ship AI-written code fast — without fake fixes or silent regressions.", body: `Wire the deterministic ${CHECKS}-check gate into every PR and give every developer ${TOOL_COUNT} local MCP tools inside their editor before code ever pushes.`, specs: [["PR Enforcement", "Diff-only blocking"], ["Agent Guard", "Fake-Fix + No-Slop"], ["Editor Loop", `${TOOL_COUNT} local MCP tools`], ["Speed", `Median ${SCAN_SECONDS} s (${proof.scan.files} files)`]], href1: "/playground", cta1: "Run a free scan →", href2: "/mcp", cta2: "See MCP Server" },
  { id: "ciso", role: "CISO & Regulated Enterprise", sub: "Zero-egress + signed evidence", headline: "Verifiable proof on every merge inside locked-down networks.", body: "Run offline inside your own infrastructure with signed JSON receipts, OWASP Top 10 & CIS Controls v8 compliance packs, and zero silent skips.", specs: [["Execution", "100% --offline capable"], ["Provenance", "verify-report signatures"], ["Frameworks", "OWASP Top 10 & CIS v8"], ["Licensing", "Org-flat across repos"]], href1: "/enterprise", cta1: "Explore Enterprise →", href2: "/product/signed-reports", cta2: "Signed Reports" },
  { id: "wp", role: "WordPress & Digital Agency", sub: "Fleet probes + plugin AST", headline: "Verify every client WordPress site and plugin release before deploy.", body: "Combine live-URL WordPress health audits, wp-config hardening, plugin CVE detection, and pre-deploy / WordPress.org PHP AST release checks.", specs: [["Live Probes", "HTTP, TLS & plugin CVEs"], ["PHP AST", "Pre-deploy & WP.org packs"], ["Hardening", "wp-config & auth checks"], ["Output", "Client-ready scorecards"]], href1: "/wp", cta1: "Explore WordPress →", href2: "/packs", cta2: "See WP Audit Packs" },
  { id: "ma", role: "M&A & Technical Due Diligence", sub: "Data room + CycloneDX SBOM", headline: "Board-ready code and license due diligence before the deal closes.", body: "Surface transitive copyleft contamination, reachable CVEs, AI model inventory, and security deal-blockers offline inside a clean data-room dossier.", specs: [["Licenses", "Transitive copyleft paths"], ["Inventory", "CycloneDX SBOM & AIBOM"], ["Deliverable", "Counsel manifest + board brief"], ["Privacy", "Runs offline on target code"]], href1: "/packs", cta1: "Inspect M&A Packs →", href2: "/product", cta2: "Full Product Catalog" },
] as const;

export function HomeHardwareLoops() {
  const [stage, setStage] = useState(0);
  const [vault, setVault] = useState(0);
  const [topo, setTopo] = useState(2);
  const [bp, setBp] = useState(0);

  const curStage = PIPE_STAGES[stage];
  const curVault = VAULT_TABS[vault];
  const curTopo = TOPOLOGIES[topo];
  const curBp = BLUEPRINTS[bp];

  return (
    <section id="architecture" className="hm-section hfl-hw" aria-labelledby="hfl-hw-h">
      <div className="hm-in hfl-stack-flow">
        {/* Band A: 3D Micro-VM Chamber + 4-Stage Pipeline */}
        <div>
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Verified Remediation &amp; Gate Pipeline</span>
              <h2 id="hfl-hw-h" className="hm-h2 hm-h2-wide">Fixes verified before review — never unverified patches.</h2>
            </div>
            <p className="hm-lede">Step through how GateTest detects real bugs, screens fake fixes, verifies remediations, and signs tamper-evident proof.</p>
          </div>
          <div className="hfl-split-2">
            <HardwareLoop src={LOOP_ASSETS.microvm.src} poster={LOOP_ASSETS.microvm.poster} caption="Isolated fix & regression verification" badge="Scan + Fix" />
            <div className="hm-plate hfl-pipe">
              <div className="hfl-pipe-tabs" role="group" aria-label="Verification pipeline stages">
                {PIPE_STAGES.map((s, idx) => (
                  <button key={s.id} type="button" className="hfl-pipe-tab min-h-11" aria-pressed={stage === idx} onClick={() => setStage(idx)}>
                    <small>{s.id}</small><strong>{s.name}</strong>
                  </button>
                ))}
              </div>
              <pre className="hfl-pipe-term">{curStage.cmd}</pre>
              <div className="hfl-pipe-foot">
                <div><strong>{curStage.title}</strong><span>{curStage.desc}</span></div>
                <Link className="btn-cta hm-btn min-h-11" href="/product/scan-and-fix">Explore Scan + Fix</Link>
              </div>
            </div>
          </div>
        </div>

        {/* Band B: 3D Ed25519 Seal + Interactive Evidence Vault */}
        <div>
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Cryptographic Provenance &amp; Audit Packs</span>
              <h2 className="hm-h2 hm-h2-wide">Signed merge receipts &amp; compliance evidence you control.</h2>
            </div>
            <p className="hm-lede">Inspect four verifiable compliance and audit deliverables generated offline straight from the engine.</p>
          </div>
          <div className="hfl-split-2 hfl-split-vault">
            <HardwareLoop src={LOOP_ASSETS.seal.src} poster={LOOP_ASSETS.seal.poster} caption="Signed report & compliance evidence" badge="verify-report" />
            <div className="hm-plate hfl-pipe">
              <div className="hfl-pipe-tabs" role="group" aria-label="Evidence deliverables">
                {VAULT_TABS.map((t, idx) => (
                  <button key={t.id} type="button" className="hfl-pipe-tab min-h-11" aria-pressed={vault === idx} onClick={() => setVault(idx)}>
                    <small>{t.sub}</small><strong>{t.label}</strong>
                  </button>
                ))}
              </div>
              <div className="hfl-vault-body">
                <h3>{curVault.title}</h3>
                <p>{curVault.body}</p>
                <pre className="hfl-pre">$ {curVault.cmd}</pre>
              </div>
              <div className="hfl-pipe-foot">
                <div><strong>Three-state honesty guaranteed</strong><span>Every unchecked file or deferred module is named explicitly.</span></div>
                <Link className="btn-secondary hm-btn min-h-11" href={curVault.href}>{curVault.cta}</Link>
              </div>
            </div>
          </div>
        </div>

        {/* Band C: 3D Sovereign Appliance + 3-Topology Switcher */}
        <div id="sovereign-appliance">
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Sovereign &amp; Air-Gapped Infrastructure</span>
              <h2 className="hm-h2 hm-h2-wide">Run in cloud, self-hosted CI, or an air-gapped Sovereign Appliance.</h2>
            </div>
            <p className="hm-lede">Zero source egress with --offline and org-flat licensing across every repository under your owner.</p>
          </div>
          <div className="hfl-split-2">
            <HardwareLoop src={LOOP_ASSETS.appliance.src} poster={LOOP_ASSETS.appliance.poster} caption="Zero-egress Sovereign Appliance" badge="--offline" />
            <div className="hm-plate hfl-topo-box">
              <div className="hfl-topo-tabs" role="group" aria-label="Deployment topologies">
                {TOPOLOGIES.map((t, idx) => (
                  <button key={t.id} type="button" className="hfl-topo-btn min-h-11" aria-pressed={topo === idx} onClick={() => setTopo(idx)}>
                    <small>{t.k}</small><strong>{t.name}</strong><span>{t.sub}</span>
                  </button>
                ))}
              </div>
              <div className="hfl-kv">
                {curTopo.spec.map(([k, v]) => <div key={k}><span>{k}</span><strong>{v}</strong></div>)}
              </div>
              <div className="hfl-actions">
                <Link className="btn-primary hm-btn min-h-11" href="/enterprise">Explore Enterprise &amp; Appliance &rarr;</Link>
                <Link className="btn-secondary hm-btn min-h-11" href="/product">View Full Product Catalog</Link>
              </div>
            </div>
          </div>
        </div>

        {/* Band D: 4-Role Deployment Blueprint Builder */}
        <div id="blueprint">
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Tailored Architecture &amp; Packaging</span>
              <h2 className="hm-h2 hm-h2-wide">Build your live GateTest deployment blueprint.</h2>
            </div>
            <p className="hm-lede">Select your organisation profile to inspect the exact modules, deployment topology, and deliverables built for your team.</p>
          </div>
          <div className="hfl-bp-tabs" role="group" aria-label="Organisation profiles">
            {BLUEPRINTS.map((item, idx) => (
              <button key={item.id} type="button" className="hm-plate hfl-bp-btn min-h-11" aria-pressed={bp === idx} onClick={() => setBp(idx)}>
                <strong>{item.role}</strong>
                <span>{item.sub}</span>
              </button>
            ))}
          </div>
          <div className="hm-plate hfl-bp-stage">
            <div>
              <span className="hfl-eyebrow">{curBp.role} Blueprint</span>
              <h3>{curBp.headline}</h3>
              <p>{curBp.body}</p>
              <div className="hfl-actions">
                <Link className="btn-cta hm-btn min-h-11" href={curBp.href1}>{curBp.cta1}</Link>
                <Link className="btn-secondary hm-btn min-h-11" href={curBp.href2}>{curBp.cta2}</Link>
              </div>
            </div>
            <div className="hfl-kv">
              {curBp.specs.map(([k, v]) => <div key={k}><span>{k}</span><strong>{v}</strong></div>)}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
