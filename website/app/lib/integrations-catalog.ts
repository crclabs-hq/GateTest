// Every way GateTest runs: the ONE list behind /integrations.
//
// Nothing here is typed that a source can say. Commands come from
// lib/cli-invocation (the strings the CLI prints), the App's permissions and
// webhook events from lib/github-app-permissions (src/core/github-app-
// permissions.js), the editor listings from lib/distribution, the Merjax door
// from lib/gluecron-door (retired-ok: file name). A channel that is not public yet says so with the
// "not public" or "not open" state instead of being hidden or dressed up as
// live; the Action and the Marketplace listing flip on distribution.actionPublic
// together with every other surface that reads it.
//
// tests/integrations-docs-links.test.js pins every internal href below to a
// route that exists.

import { ACTION_USES, distribution, GITHUB_ACTION_MARKETPLACE_URL, NPM_CLI_URL, SURFACES } from "./distribution";
import { APP_PERMISSIONS, WEBHOOK_EVENTS, appInstallUrl } from "./github-app-permissions";
import { GLUECRON_DOOR } from "./gluecron-door"; // retired-ok: the module keeps its compatibility name
import { CLI_PACKAGE, ciScanLine, npxCommand } from "./cli-invocation";
import { SITE_URL } from "./site-url";

export type IntegrationState = "available" | "not-public" | "not-open";
export type IntegrationGroupId = "host" | "machine" | "agent";

export interface IntegrationLink {
  label: string;
  /** A site route ("/mcp"), or an absolute URL when `external` is set. */
  href: string;
  external?: boolean;
}

export interface Integration {
  id: string;
  group: IntegrationGroupId;
  title: string;
  summary: string;
  state: IntegrationState;
  /** The word beside the state mark. */
  stateWord: string;
  /** What the visitor can paste today, with a one-line label. */
  snippet?: { label: string; code: string };
  /** Plain facts that are true of this channel, one line each. */
  facts?: string[];
  links: IntegrationLink[];
}

export const GROUPS: { id: IntegrationGroupId; title: string; lede: string }[] = [
  { id: "host", title: "On your git host", lede: "A check on every push and pull request, with the verdict where your team already looks." },
  { id: "machine", title: "On your machine", lede: "The same engine before the code leaves your laptop. Free, offline, no account." },
  { id: "agent", title: "In your agent and your code", lede: "Hand the scanner to a coding agent, or call it from your own tooling." },
];

const editors = SURFACES.filter((s) => s.id === "vscode" || s.id === "openvsx");
const marketplaceLive = distribution.actionPublic;

type AppPermission = { key: string; display: string; label: string; why: string };

/** The App's scopes and events, read from the one declaration. */
export const APP_FACTS = {
  permissions: (APP_PERMISSIONS as AppPermission[]).map((p) => ({
    key: p.key,
    display: p.display,
    label: p.label,
    why: p.why,
  })),
  events: WEBHOOK_EVENTS as string[],
};

// The generic MCP config block: it works with any MCP client, so no client is
// named (tests/public-copy-vendor-neutral.test.js).
export const MCP_CONFIG = `{ "mcpServers": { "gatetest": { "command": "npx", "args": ["-y", "@gatetest/mcp-server"] } } }`;

const API_CURL = `curl -X POST ${SITE_URL}/api/v1/scan \\
  -H "Authorization: Bearer gt_live_YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "repo_url": "https://github.com/owner/repo", "tier": "quick" }'`;

export const INTEGRATIONS: Integration[] = [
  {
    id: "github-app",
    group: "host",
    title: "GitHub App",
    summary: "Install once. Every push and pull request is scanned, with a commit status and one comment per pull request.",
    state: "available",
    stateWord: "Available",
    snippet: { label: "Make the check block, in .gatetest.json", code: `{ "mode": "strict" }` },
    facts: [
      "Starts in advisory mode: the check stays green until you switch to strict.",
      "Free to install. Pick single repositories or the whole organisation.",
      `Asks for ${APP_FACTS.permissions.length} permission scopes and listens for ${APP_FACTS.events.length} webhook events, all listed on the install page.`,
    ],
    links: [
      { label: "Install and permissions", href: "/github/setup" },
      { label: "Install on GitHub", href: appInstallUrl(), external: true },
    ],
  },
  {
    id: "github-action",
    group: "host",
    title: "GitHub Action",
    summary: marketplaceLive
      ? "A gate in your workflow that blocks on what matters and stays quiet on what does not. Baselines, diff scope and SARIF are built in."
      : "The Action opens once its repository is public. Until then the same gate runs in any CI straight from npm, with no secret to set up.",
    state: marketplaceLive ? "available" : "not-public",
    stateWord: marketplaceLive ? "Available" : "Not public yet",
    snippet: marketplaceLive
      ? { label: "In a workflow step", code: ACTION_USES }
      : { label: "In any CI step today", code: ciScanLine({ suite: "standard" }) },
    facts: [
      "Fails the build on blocking findings; report-only mode never does.",
      "Writes SARIF and JUnit for the code-scanning and test tabs.",
    ],
    links: marketplaceLive
      ? [
          { label: "Adopt it in a day", href: "/docs/baseline" },
          { label: "On the Marketplace", href: GITHUB_ACTION_MARKETPLACE_URL, external: true },
        ]
      : [{ label: "Adopt it in a day", href: "/docs/baseline" }],
  },
  {
    id: "merjax",
    group: "host",
    title: "Merjax",
    summary: "A native merge check on your Merjax repositories. The install is not open yet; the CLI already opens a fix pull request when the remote is Merjax.",
    state: "not-open",
    stateWord: GLUECRON_DOOR.stateWord, // retired-ok: compatibility export name
    snippet: {
      label: "Fix pull request on a Merjax remote",
      code: `export MERJAX_API_TOKEN=<your token>\n${npxCommand("--suite standard --auto-pr")}`,
    },
    facts: ["The fix step also needs your own AI key; the scan does not."],
    links: [{ label: "Hear when it opens", href: "/connect/merjax" }],
  },
  {
    id: "marketplace",
    group: "host",
    title: "GitHub Marketplace",
    summary: marketplaceLive
      ? "GateTest is listed. Install it from the listing and manage billing where your other tools sit."
      : "GateTest is not listed on the Marketplace yet. The App installs directly today, with the same checks and permissions the listing will show.",
    state: marketplaceLive ? "available" : "not-public",
    stateWord: marketplaceLive ? "Listed" : "Not listed yet",
    links: marketplaceLive
      ? [{ label: "Open the listing", href: GITHUB_ACTION_MARKETPLACE_URL, external: true }]
      : [{ label: "Install the App directly", href: "/github/setup" }],
  },
  {
    id: "cli",
    group: "machine",
    title: "Command line",
    summary: "One command scans any folder and prints a verdict, the exact lines and the fix for each. Runs offline.",
    state: "available",
    stateWord: "Available",
    snippet: { label: "First scan, no install", code: npxCommand("--suite quick") },
    facts: [`Published on npm as ${CLI_PACKAGE}.`, "Free. No account. Add --offline to keep everything on the machine."],
    links: [
      { label: "Quickstart", href: "/quickstart" },
      { label: "CLI usage", href: "/docs#cli" },
      { label: "On npm", href: NPM_CLI_URL, external: true },
    ],
  },
  {
    id: "pre-push",
    group: "machine",
    title: "Pre-push hook",
    summary: "Scan only the files you changed before every push, so the bug never reaches the pull request.",
    state: "available",
    stateWord: "Available",
    snippet: { label: "In .husky/pre-push, or .git/hooks/pre-push", code: npxCommand("--suite quick --diff") },
    facts: ["Add --report-only to see findings without blocking the push."],
    links: [{ label: "All CLI flags", href: "/docs#cli" }],
  },
  ...editors.map<Integration>((s) => ({
    id: s.id,
    group: "machine",
    title: s.id === "vscode" ? "VS Code extension" : "Open VSX extension",
    summary: s.pitch,
    state: "available",
    stateWord: "Available",
    facts: [`${s.where}.`, s.free],
    links: [{ label: s.cta.label, href: s.cta.href, external: true }],
  })),
  {
    id: "mcp",
    group: "agent",
    title: "MCP server",
    summary: "Give a coding agent the scanner, the test runner and the fix verifier as tools. It finds the bug, fixes it and proves the fix.",
    state: "available",
    stateWord: "Available",
    snippet: { label: "In your MCP client's config", code: MCP_CONFIG },
    facts: ["Works with any MCP client.", "Free on your own machine. The hosted endpoint is a paid add-on."],
    links: [
      { label: "Tools and setup", href: "/mcp" },
      { label: "Tool list", href: "/docs#mcp" },
    ],
  },
  {
    id: "api",
    group: "agent",
    title: "REST API",
    summary: "Scan a repository or upload files directly from your own pipeline. Bearer key, JSON response, safe to retry.",
    state: "available",
    stateWord: "Available",
    snippet: { label: "Start a scan", code: API_CURL },
    links: [{ label: "API reference", href: "/docs/api" }],
  },
];

/** Counts for the page's figure row, computed from the list above. */
export function integrationCounts() {
  const available = INTEGRATIONS.filter((i) => i.state === "available").length;
  return { total: INTEGRATIONS.length, available, notYet: INTEGRATIONS.length - available };
}
