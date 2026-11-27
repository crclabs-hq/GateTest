// The documentation index behind /docs: the ONE list of what is documented
// and where. Every entry points at a route that exists
// (tests/integrations-docs-links.test.js reads each `href:` below and checks
// the page file). Commands come from lib/cli-invocation, the strings the CLI
// itself prints; the flag descriptions are condensed from `gatetest --help`.
// A subject with no page of its own is listed under EVIDENCE_COMMANDS with the
// command that documents it, never with an invented link.

import { BASELINE_INIT, npxCommand } from "./cli-invocation";

export type DocsGroupId = "start" | "run" | "reference" | "evidence";

export interface DocsEntry {
  title: string;
  summary: string;
  href: string;
  group: DocsGroupId;
  /** Extra words a visitor might type that the title and summary do not hold. */
  keywords: string[];
}

export const DOCS_GROUPS: { id: DocsGroupId; title: string; lede: string }[] = [
  { id: "start", title: "Get started", lede: "From nothing to a first verdict in a few minutes." },
  { id: "run", title: "Run it", lede: "Where GateTest plugs in, and how to call it." },
  { id: "reference", title: "Reference", lede: "Every module, every setting, every way to quiet a finding." },
  { id: "evidence", title: "Evidence and trust", lede: "What the engine measured about itself, and what it does with your code." },
];

export const DOCS_ENTRIES: DocsEntry[] = [
  { group: "start", title: "Quickstart", href: "/quickstart", summary: "Run GateTest with npx, connect the repository, capture a baseline so only new findings count, then open a pull request.", keywords: ["install", "npx", "first scan", "getting started"] },
  { group: "start", title: "For developers", href: "/developers", summary: "The CLI, the CI line and the MCP config in one page, with a captured real run.", keywords: ["cli", "ci", "github action", "sample run"] },
  { group: "start", title: "Adopt it on an existing codebase", href: "/docs/baseline", summary: "Capture a baseline, report without blocking until a date, then enforce on new findings only.", keywords: ["baseline", "report only", "legacy", "onboarding"] },
  { group: "start", title: "Try it in the browser", href: "/playground", summary: "Scan a public repository without installing anything.", keywords: ["playground", "demo", "free scan"] },

  { group: "run", title: "Integrations", href: "/integrations", summary: "Every way GateTest runs, with a setup snippet for each and its current state.", keywords: ["github app", "action", "merjax", "hook", "marketplace", "editor"] },
  { group: "run", title: "GitHub App setup", href: "/github/setup", summary: "Install the App, see the permissions it asks for and what the next push produces.", keywords: ["permissions", "webhook", "commit status", "pull request comment"] },
  { group: "run", title: "MCP server", href: "/mcp", summary: "The scanner, test runner and fix verifier as tools for a coding agent, with the full tool list.", keywords: ["agent", "tools", "model context protocol"] },
  { group: "run", title: "REST API", href: "/docs/api", summary: "Scan a repository or upload files from your own pipeline. Bearer key, JSON response, idempotency.", keywords: ["curl", "bearer", "api key", "v1"] },

  { group: "reference", title: "Module catalogue", href: "/modules", summary: "Every check the engine runs, grouped by category, each with its own page.", keywords: ["checks", "rules", "security", "accessibility", "list"] },
  { group: "reference", title: "Configuration and suppression", href: "/docs/configuration", summary: ".gatetestignore syntax, auto-softening, the noise report and .gatetest.json options.", keywords: ["gatetestignore", "false positive", "silence", "config", "ignore"] },
  { group: "reference", title: "How it works", href: "/how-it-works", summary: "The static engine, the fix step and the deliverable, end to end.", keywords: ["architecture", "engine", "deterministic"] },
  { group: "reference", title: "Glossary", href: "/glossary", summary: "Plain-English definitions of the quality and security terms the reports use.", keywords: ["sast", "sarif", "sbom", "terms"] },
  { group: "reference", title: "CWE Top 25", href: "/find", summary: "The most dangerous software weaknesses, with the modules that catch each class and how to fix it.", keywords: ["cwe", "owasp", "vulnerability"] },

  { group: "evidence", title: "Precision", href: "/precision", summary: "Blocking findings on pinned commits of well-known repositories, regenerated from a real run.", keywords: ["false positives", "accuracy", "corpus"] },
  { group: "evidence", title: "Noise report", href: "/noise", summary: "Per rule, how often it fires and how often teams silence it.", keywords: ["false positive rate", "silenced"] },
  { group: "evidence", title: "Trust", href: "/trust", summary: "What GateTest does with your code, what it never does, and the controls behind each statement.", keywords: ["security", "privacy", "data handling", "disclosure"] },
  { group: "evidence", title: "Regulation mapping", href: "/regulation", summary: "The technical findings that auditors sample under the major compliance regimes.", keywords: ["compliance", "audit", "soc", "pci", "gdpr"] },
  { group: "evidence", title: "Changelog", href: "/changelog", summary: "Release notes grouped by version into new, improved and fixed.", keywords: ["release notes", "versions"] },
  { group: "evidence", title: "Status", href: "/status", summary: "Live health of every GateTest surface, with the running build.", keywords: ["uptime", "incidents"] },
];

export interface QuickCommand {
  label: string;
  command: string;
}

/** Quick-start commands: each is a real invocation from `gatetest --help`. */
export const QUICK_COMMANDS: QuickCommand[] = [
  { label: "Scan this folder", command: npxCommand("--suite quick") },
  { label: "Scan only what changed", command: npxCommand("--suite quick --diff") },
  { label: "Adopt on an existing codebase", command: npxCommand(BASELINE_INIT) },
  { label: "List every module", command: npxCommand("--list") },
  { label: "Machine-readable result", command: npxCommand("--suite standard --json") },
  { label: "SARIF for code scanning", command: npxCommand("--suite standard --sarif") },
];

/** Verify-report and the compliance pack have no page yet; the CLI documents them. */
export const EVIDENCE_COMMANDS: QuickCommand[] = [
  { label: "Check a report's signature and findings digest", command: npxCommand("verify-report <file>") },
  { label: "Write the compliance evidence pack", command: npxCommand("--suite full --compliance") },
];

export interface CliFlag {
  flag: string;
  does: string;
}

/** The flags a first-time user needs, condensed from `gatetest --help`. */
export const CLI_FLAGS: CliFlag[] = [
  { flag: "--suite <name>", does: "Pick a suite: quick, standard or full." },
  { flag: "--module <name>", does: "Run one module by name." },
  { flag: "--skip-module <name>", does: "Skip a module within the chosen suite. Repeatable." },
  { flag: "--diff", does: "Only scan git-changed files, and run only the tests that import them." },
  { flag: "--since <ref> / --pr", does: "Incremental scan against a branch, tag or commit; --pr finds the base in CI." },
  { flag: "--report-only", does: "Report findings but never fail the gate." },
  { flag: "--report-only-until <date>", does: "Report-only until a UTC date, then enforce automatically." },
  { flag: "--strict", does: "Force blocking even when a report-only setting is on." },
  { flag: "--baseline", does: "Snapshot current findings; later runs fail only on new ones." },
  { flag: "--accept-risk <id> --reason <text>", does: "Record an expiring override for one real finding; it is always reported." },
  { flag: "--format json / --json", does: "One JSON document on stdout; progress goes to stderr." },
  { flag: "--sarif", does: "Write SARIF for GitHub code scanning." },
  { flag: "--offline", does: "Nothing leaves this machine." },
  { flag: "--compliance", does: "Write the signed compliance evidence pack." },
  { flag: "--noise", does: "Show which modules fire often for this repository." },
  { flag: "--fix / --auto-pr", does: "Fix safe issues in place, or open a pull request with AI fixes (needs your own AI key)." },
];

/** The five .gatetestignore forms, as the configuration page documents them. */
export const IGNORE_FORMS: QuickCommand[] = [
  { label: "One rule from one module", command: "module:rule" },
  { label: "A whole module", command: "module" },
  { label: "A rule wherever it fires", command: "*:rule" },
  { label: "A rule within a path", command: "module:rule@glob" },
  { label: "A path entirely", command: "vendor/**" },
];
