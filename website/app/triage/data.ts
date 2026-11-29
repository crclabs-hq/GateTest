/**
 * Static content for the page next to it. Moved out of page.tsx unchanged so the
 * page stays under the 500-line file limit.
 */

export const CASCADE_RULES = [
  {
    n: 1,
    label: "All three scans failed",
    condition: "Source, server, and browser scans all errored before producing signal",
    verdict: "UNKNOWN (low confidence)",
  },
  {
    n: 2,
    label: "Server unreachable + browser cannot paint",
    condition: "Server returns 5xx or DNS-fails AND browser sees navigation / network failures",
    verdict: "SERVER (high confidence)",
  },
  {
    n: 3,
    label: "Browser runtime errors, source clean, server healthy",
    condition: "Browser shows uncaught errors / hydration mismatches, but source HEAD is clean",
    verdict: "BUILD (medium confidence) — deploy / bundle mismatch",
  },
  {
    n: 4,
    label: "Browser runtime + matching source family",
    condition: "Browser errors line up with Error Swallow / N+1 Queries / Async Iteration / Race Condition / Resource Leak findings in source",
    verdict: "SOURCE (high confidence)",
  },
  {
    n: 5,
    label: "Server security / header / TLS findings only",
    condition: "Server is reachable but flags CSP, HSTS, X-Frame, TLS, or cookie hardening errors",
    verdict: "SERVER (medium confidence)",
  },
  {
    n: 6,
    label: "Source has errors, server + browser healthy",
    condition: "Static scan flags errors but neither runtime layer is symptomatic yet",
    verdict: "SOURCE (medium confidence) — latent",
  },
  {
    n: 7,
    label: "Browser scan unavailable, one other layer dominates",
    condition: "Browser endpoint failed but source or server has ≥3x the issue load of the other",
    verdict: "SOURCE or SERVER (medium confidence) — dominant layer",
  },
  {
    n: 8,
    label: "Two or more layers each noisy",
    condition: "Two or three layers each have ≥3 errors or ≥1 failed module",
    verdict: "MIXED (medium confidence) — operator must triage each layer",
  },
  {
    n: 9,
    label: "Fallback",
    condition: "No correlator rule matched the observed pattern",
    verdict: "UNKNOWN (low confidence)",
  },
];

export const LIMITATIONS = [
  {
    title: "Heuristic, not provable",
    body:
      "The verdict reflects signal alignment across the three layers, not a mathematical proof. Confidence (high / medium / low) is reported on every verdict — treat low-confidence verdicts as a starting point for human review, not a final answer.",
  },
  {
    title: "Source layer = standard Quick scan",
    body:
      "The source layer reuses GateTest's Quick tier — same modules, same depth. We do not re-run a deeper scan for triage; the value is the cross-layer cascade, not a heavier source pass.",
  },
  {
    title: "Browser layer needs the page to load",
    body:
      "The headless browser scan requires the live URL to render. If your origin is hard-down (rule 2 territory) the browser layer can only confirm 'cannot paint' — it cannot reach inside an unreachable origin.",
  },
  {
    title: "We do not see inside your private network",
    body:
      "Server and browser probes go through the public internet. If the bug only reproduces inside your VPC or behind a corporate proxy, the triage cannot reach it. Use the CLI in your environment for that case.",
  },
];

export const USE_CASES = [
  {
    title: "A customer reports a bug, you don't know which layer owns it",
    body:
      "Frontend dev says it's an API bug. Backend dev says it's a frontend bug. Triage runs all three layers in parallel and points at the one that actually owns the failure.",
  },
  {
    title: "Static scan flagged something — does it show up live?",
    body:
      "A Quick scan emitted 20 errors. Are any of them actually breaking the production site right now, or are they latent? Rule 4 (source matches browser runtime) vs Rule 6 (latent only) is the answer.",
  },
  {
    title: "Pre-release smoke test",
    body:
      "Before a launch announcement: confirm source is clean, server is responding with the right headers, and the browser doesn't see runtime errors. One workflow, one verdict.",
  },
];

export const STEPS = [
  {
    n: "01",
    t: "Scans run in parallel",
    d: "/api/scan/run (source), /api/scan/server (server), /api/web/scan (browser) — fired together.",
  },
  {
    n: "02",
    t: "Each layer normalised",
    d: "summariseLayer() collapses module-specific shapes into a common {ok, totalIssues, failedModules, topFindings} struct.",
  },
  {
    n: "03",
    t: "9-rule cascade",
    d: "Pure-logic correlator walks the rules top-down; first matching rule wins. No model in this step — fully deterministic.",
  },
  {
    n: "04",
    t: "Localised verdict",
    d: "Returns {layer, confidence, headline, rationale, recommendedNext} — one of SOURCE / SERVER / BROWSER / BUILD / MIXED / UNKNOWN.",
  },
];

/**
 * Layer accents. `text` reads on the light page, `panelText` on the dark
 * diagram panels; the tint and border work on both.
 */
export const STAGE_ICONS = [
  {
    name: "SOURCE",
    role: "Static analysis of the repo",
    detail: "Quick-tier static scan — syntax, lint, secrets, code quality — from the same engine as a repo scan. Looks at the code on disk.",
    color: "from-blue-500/15 to-blue-500/5",
    border: "border-blue-500/30",
    text: "text-blue-700",
    panelText: "text-blue-300",
  },
  {
    name: "SERVER",
    role: "Live probe of the origin",
    detail: "Headers, TLS, status codes, CORS, security posture, response times.",
    color: "from-red-500/15 to-red-500/5",
    border: "border-red-500/30",
    text: "text-red-700",
    panelText: "text-red-300",
  },
  {
    name: "BROWSER",
    role: "Headless render of the URL",
    detail: "Uncaught errors, hydration mismatches, console output, network failures.",
    color: "from-amber-500/15 to-amber-500/5",
    border: "border-amber-500/30",
    text: "text-amber-700",
    panelText: "text-amber-300",
  },
];
