/**
 * The MCP tool catalog — single source of truth for every surface that
 * mentions the tool count (MCP page, homepage agent-tools section).
 * The count is derived, never hand-written, so a stale typed count can't recur.
 */

import siteStats from "../data/site-stats.json";

// Suite sizes come from the engine via scripts/generate-site-stats.js —
// the quick-suite size was hand-typed here one below the engine's (2026-09-02).
const SUITES = siteStats.suites as Record<string, number>;
const QUICK_SUITE_MODULES = SUITES.quick;
const STANDARD_SUITE_MODULES = SUITES.standard;
const FULL_SUITE_MODULES = SUITES.full; // the local MCP server runs the engine suite

export const ALL_TOOLS = [
  // Free
  { name: "check_health", paid: false, desc: "Verify GateTest engine is operational" },
  { name: "list_modules", paid: false, desc: `List all ${siteStats.modules.total} modules with descriptions` },
  { name: "get_badge", paid: false, desc: "Get embeddable README badge for any repo" },
  { name: "scan_url", paid: false, desc: "Quick scan any live URL via hosted API" },
  { name: "scan_local (quick)", paid: false, desc: `${QUICK_SUITE_MODULES}-module quick suite on your machine (not the hosted Quick Scan tier) — syntax, lint, secrets, codeQuality, and more` },
  // Also free — every local tool is ungated (GATED_TOOLS is empty, 2026-07-23)
  { name: "scan_local (standard/full/smart)", paid: false, desc: `${STANDARD_SUITE_MODULES}-module standard, ${FULL_SUITE_MODULES}-module full, or diff-aware smart scan` },
  { name: "run_module", paid: false, desc: "Run one specific module against a path" },
  { name: "fix_issue", paid: false, desc: "AI-driven auto-fix for a specific finding" },
  { name: "explain_finding", paid: false, desc: "Forensic-tier AI diagnosis per finding" },
  { name: "compose_pr", paid: false, desc: "Render a PR body for a set of fixes" },
  { name: "capture_screenshot", paid: false, desc: "Live page: screenshot any live URL or localhost to see the rendered page" },
  { name: "get_visual_diff", paid: false, desc: "Live page: baseline vs current visual diff to catch UI regressions" },
  { name: "run_live_checks", paid: false, desc: "Live page: runtime errors, console warnings, API health on any URL" },
  { name: "get_production_errors", paid: false, desc: "Production errors: top Sentry / Datadog / Rollbar errors with file:line attribution" },
  { name: "verify_fix", paid: false, desc: "Verify: re-scan changed files for hard pass/fail proof the fix worked" },
  { name: "run_tests", paid: false, desc: "Verify: auto-detect + run the project's test suite (Jest/Vitest/pytest/cargo/go)" },
  { name: "stream_logs", paid: false, desc: "Verify: tail a running process or log file in real time (up to 60s)" },
  { name: "query_db", paid: false, desc: "Verify: read-only SQL/NoSQL queries (Postgres/MySQL/SQLite/MongoDB/Redis)" },
  { name: "http_request", paid: false, desc: "Verify: call any API with auth headers, follow redirects, inspect responses" },
  { name: "audit_log", paid: false, desc: "Query past local scans in the memory store" },
  { name: "compare_repos", paid: false, desc: "Cross-repo prior-art lookup via memory store" },
  { name: "get_report", paid: false, desc: "Retrieve full result of the last scan this session" },
  { name: "scan_repo", paid: false, desc: "Scan any public git repo via the hosted API" },
  { name: "resolve_stack_trace", paid: false, desc: "Production errors: minified/bundled stack trace → original file:line via source maps" },
  { name: "blame_regression", paid: false, desc: "Production errors: which git commit introduced this line — read-only, ranks candidates across a stack trace" },
  { name: "sovereign_aibom", paid: false, desc: "Offline CycloneDX 1.6 AI Bill of Materials (AIBOM) inventory for a local repository" },
  { name: "sovereign_php_audit", paid: false, desc: "Offline PHP/WordPress AST/CFG security audit for SQLi, unauth AJAX, and open REST callbacks" },
  { name: "sovereign_ide_audit", paid: false, desc: "Offline static provenance and supply-chain malware audit for unpacked IDE extensions" },
  { name: "sovereign_ci_template", paid: false, desc: "SHA-pinned, zero-egress sovereign verification CI templates for GitHub Actions, GitLab, and Forgejo" },
  { name: "sovereign_trust_verify", paid: false, desc: "Offline DSSE v1 Ed25519 merge attestation verification against a multi-key trust bundle or public key" },
  { name: "sovereign_calibrate", paid: false, desc: "Offline deterministic AST/CFG prover calibration with Wilson 95% lower bounds and TP/FP/TN/FN matrices" },
  { name: "report_defect", paid: false, desc: "Report a GateTest defect (module, rule, minimal reproduction) into one deduplicated issue" },
];

// Distinct tool count — scan_local appears twice above (quick = free,
// full/smart = paid) but is one tool on the server.
export const TOOL_COUNT = new Set(ALL_TOOLS.map((t) => t.name.split(" ")[0])).size;

// The server's own count lives in siteStats.mcpTools (bin/gatetest-mcp.mjs,
// measured by generate-site-stats). tests/website-claims-sync.test.js compares
// this catalogue against it name by name — a tool added to the server must be
// listed here.
