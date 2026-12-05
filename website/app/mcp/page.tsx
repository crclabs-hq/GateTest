import type { Metadata } from "next";
import McpCheckoutButton from "./McpCheckoutButton";
import { ALL_TOOLS, TOOL_COUNT } from "./tools-data";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { SITE_URL, siteUrl } from "@/app/lib/site-url";
import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";
import { distribution, SOURCE_REPO_URL } from "@/app/lib/distribution";
import { PaidOnly } from "@/app/components/ScanCta";
import { readSalesState } from "@/app/lib/sales-state";
import { tierPrice } from "@/app/lib/format-price";
import { withDefaultOgImage } from "@/app/lib/seo/schema";

/** The hosted-endpoint button label: the price appears only while sales are open. */
function mcpButtonLabel(): string {
  return readSalesState() === "open" ? `Get the hosted endpoint — ${tierPrice("mcp")} →` : "Get the hosted endpoint";
}

export const metadata: Metadata = withDefaultOgImage({
  alternates: { canonical: siteUrl("/mcp") },
  title: "GateTest MCP — Free Local Server, $29/mo Hosted Endpoint",
  description:
    `The full ${TOTAL_MODULES}-module GateTest engine inside Cursor, Windsurf, and any MCP-compatible AI client — 100% free on your own machine. $29/mo adds the hosted endpoint for web/mobile AI clients plus hosted scan history.`,
  openGraph: {
    title: `GateTest MCP — The ${TOTAL_MODULES}-Module Engine in Your Editor`,
    description:
      `GateTest for coding agents: scan the code, look at the live page, read production errors, verify the fix. All ${TOOL_COUNT} tools are free on your machine. $29/mo for the hosted endpoint (web/mobile AI clients) + hosted history.`,
    url: "/mcp",
  },
});

// The local install is the standard MCP `mcpServers` config block — every
// stdio-capable client (CLI agents, Cursor, Windsurf, Cline, Zed, desktop
// apps) accepts this shape, so no client is named (public copy never names
// an AI vendor — tests/public-copy-vendor-neutral.test.js).
const LOCAL_SERVER_CONFIG = `{ "mcpServers": { "gatetest": { "command": "npx", "args": ["-y", "@gatetest/mcp-server"] } } }`;

const FAQ = [
  {
    q: "What's free?",
    a: "The entire local server. Every tool — full-suite scans, screenshots, production errors, run_tests, fix_issue — runs 100% free on your own machine via npx @gatetest/mcp-server (AI tools use your own AI provider key). The $29/mo key unlocks the HOSTED endpoint: use GateTest from your AI client on web/mobile or locked-down machines where you can't run npm, plus hosted scan history. On the hosted endpoint, check_health, list_modules, get_badge, scan_url, and scan_repo work with no key at all.",
  },
  {
    q: "How do I get my API key?",
    a: "Subscribe in the hosted endpoint section above. Your key (format: gtmcp_xxx) is emailed to you within seconds of checkout completing.",
  },
  {
    q: "How do I add it to my MCP client?",
    a: `Free local server (every tool): add the server to your MCP client's config as ${LOCAL_SERVER_CONFIG}\nHosted endpoint (web/mobile AI clients): add ${SITE_URL}/api/mcp as a custom connector / remote MCP server, with Authorization: Bearer gtmcp_xxx for the paid tools.`,
  },
  {
    q: "Does the key expire?",
    a: "Your key is valid as long as your subscription is active. Cancel anytime — the key stops working at the end of your billing period.",
  },
  {
    q: "Can I use it with Cursor, Windsurf, or other MCP clients?",
    a: "Yes. GateTest MCP follows the MCP spec — any client that supports stdio transport works. Set GATETEST_API_KEY in the environment for that server.",
  },
  {
    q: "Who pays for the AI fixes — and can I choose the analysis depth?",
    a: "You do, and you pay your AI provider directly (bring-your-own-key). AI fixes run on YOUR own AI provider key — calls go straight from your machine to the provider, never through our servers, and you control the spend. Pick the analysis depth per call with the `model` argument: the default is the fastest and cheapest; the deeper options cost more per token and are listed in the tool description. On the hosted endpoint, fix_issue and explain_finding run on our key and are covered by the subscription. No other QA tool lets you do this.",
  },
];

// One neutral card style for every group; a single brand-colour emphasis (tokens only).
const TAG = "text-accent";

const CODE = "rounded-lg bg-panel text-emerald-300 border border-panel-border p-3 text-xs font-mono overflow-x-auto whitespace-pre-wrap break-all";

const INSTALL_PATHS = [
  {
    title: "Web & mobile AI clients",
    tag: "zero install",
    tagClass: TAG,
    hint: "Your AI client's settings → connectors / remote MCP servers → add this URL",
    code: `URL: ${SITE_URL}/api/mcp`,
  },
  {
    title: "Local install (CLI agents & editors)",
    tag: `full ${TOOL_COUNT} tools`,
    tagClass: TAG,
    hint: "Add to your MCP client's config — unlocks scan_local, run_tests, query_db, stream_logs",
    code: LOCAL_SERVER_CONFIG,
  },
  {
    title: "Cursor / Windsurf / Cline / Zed",
    tag: "",
    tagClass: "",
    hint: "MCP settings → Add server (URL or command, both work)",
    code: `${SITE_URL}/api/mcp`,
  },
];

const VALUE_PROPS = [
  {
    label: "Scan", title: "Scan the code",
    items: [
      ["scan_local", "run the quick, standard, full, or diff-aware suite against a local path."],
      ["scan_url / scan_repo", "scan a live URL or a public repository through the hosted API."],
      ["fix_issue", "propose a fix for a specific finding, then compose the pull request body."],
    ],
  },
  {
    label: "Live page", title: "See the live page",
    items: [
      ["capture_screenshot", "capture the rendered page as an image. Works on localhost, staging, and production."],
      ["get_visual_diff", "baseline vs current comparison to catch visual regressions."],
      ["run_live_checks", "runtime error sweep, console warnings, and API health against any URL."],
    ],
  },
  {
    label: "Errors", title: "Read production errors",
    items: [
      ["get_production_errors", "pull your top Sentry, Datadog, or Rollbar errors with file:line attribution so the agent fixes what production reports first."],
      ["resolve_stack_trace", "map a minified stack trace back to the original file and line via source maps."],
      ["blame_regression", "find the git commit that introduced a line. Read-only."],
    ],
  },
  {
    label: "Verify", title: "Verify the fix",
    items: [
      ["verify_fix", "re-run the relevant modules on changed files. Pass/fail verdict so your agent knows the fix actually worked."],
      ["run_tests", "auto-detect and run Jest, Vitest, pytest, cargo test, or go test. Structured pass/fail per test."],
      ["stream_logs", "tail a running process or log file live for up to 60s while your agent is debugging."],
      ["query_db", "read-only SQL and NoSQL queries (Postgres, MySQL, SQLite, MongoDB, Redis) without leaving the session."],
      ["http_request", "call any API with auth headers, inspect responses, follow redirects. Closes the loop: scan → fix → test → verify → done."],
    ],
  },
];

function LockIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
      <rect x="4" y="11" width="16" height="9" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  );
}

export default function McpPage() {
  return (
    <main>
      <PageHero
        eyebrow="MCP Integration"
        title="GateTest MCP server"
        lede={<>
          GateTest for coding agents: scan the code, look at the live page, read production errors,
          verify the fix. The full <span className="text-foreground font-semibold">{TOTAL_MODULES}-module scanner</span> inside your AI
          assistant, plus {TOOL_COUNT} tools in all.{" "}
          <span className="text-foreground font-semibold">100% free on your own machine</span> — Cursor,
          Windsurf, any MCP agent.
        </>}
        actions={
          <a href="#install" className="btn-cta inline-flex items-center px-6 py-3 text-sm font-semibold rounded-xl">Install free locally</a>
        }
      >
        {/* Free install first — the local server is the product's front door */}
        <div className="rounded-xl bg-panel text-panel-foreground border border-panel-border overflow-hidden shadow-lg">
          <div className="px-4 py-3 border-b border-panel-border bg-panel-alt">
            <p className="text-emerald-400 text-xs font-mono uppercase tracking-wider">Free · every tool · your machine, your keys</p>
          </div>
          <pre className="p-5 text-emerald-300 text-sm font-mono overflow-x-auto whitespace-pre-wrap break-all">
{`npx -y @gatetest/mcp-server

# or, in your MCP client's config:
${LOCAL_SERVER_CONFIG}`}
          </pre>
        </div>

        {/* Paid: the hosted endpoint */}
        <div className="card mt-6 p-5">
          <p className="text-muted text-sm">
            Can&apos;t run npm — or want GateTest inside <span className="text-foreground font-semibold">your AI client on web and mobile</span>?
            The hosted endpoint runs the scans on our infrastructure and keeps your scan history.
          </p>
          <div className="mt-4">
            <McpCheckoutButton label={mcpButtonLabel()} />
          </div>
          <PaidOnly>
            <div className="flex items-baseline gap-2 mt-4">
              <span className="font-display text-4xl font-bold text-accent">{tierPrice("mcp").replace("/mo", "")}</span>
              <span className="text-muted text-sm">/ month — hosted endpoint</span>
            </div>
            <p className="text-muted text-xs mt-2">Cancel anytime · API key emailed when checkout completes · The local server stays free forever</p>
          </PaidOnly>
        </div>
      </PageHero>

      {/* Install paths — every environment */}
      <Section
        id="install"
        title="Install anywhere — 30 seconds, any environment"
        lede="The free local server runs in any MCP client on your machine. The hosted endpoint, for web and mobile clients, is a separate paid option: its availability is stated above."
      >
        <div className="grid md:grid-cols-2 gap-4">
          <div className="card p-5">
            <h3 className="font-semibold text-foreground mb-1">{INSTALL_PATHS[0].title} <span className={`${TAG} text-xs font-normal ml-1`}>{INSTALL_PATHS[0].tag}</span></h3>
            <p className="text-muted text-xs mb-3">{INSTALL_PATHS[0].hint}</p>
            <pre className={CODE}>{INSTALL_PATHS[0].code}</pre>
          </div>
          <div className="card p-5">
            <h3 className="font-semibold text-foreground mb-1">Desktop AI apps {distribution.actionPublic && <span className={`${TAG} text-xs font-normal ml-1`}>one-click</span>}</h3>
            {/* The bundle is a release asset of the Action's repository: offered only once it is public. */}
            {distribution.actionPublic && (<>
            <p className="text-muted text-xs mb-3">Desktop apps that take .mcpb bundles: download it, double-click it — done</p>
            <a
              href={`${SOURCE_REPO_URL}/releases/download/v1.1.3/gatetest.mcpb`}
              className="btn-secondary inline-block text-sm font-semibold rounded-lg px-4 py-2 mb-3"
            >
              ⬇ Download gatetest.mcpb
            </a>
            </>)}
            <p className="text-muted text-xs">
              {distribution.actionPublic ? "Or paste" : "Paste"} into the app&apos;s MCP config:{" "}
              <span className="font-mono text-foreground-secondary break-all">{`{ "mcpServers": { "gatetest": { "url": "${SITE_URL}/api/mcp" } } }`}</span>
            </p>
          </div>
          {INSTALL_PATHS.slice(1).map((p) => (
            <div key={p.title} className="card p-5">
              <h3 className="font-semibold text-foreground mb-1">{p.title}{p.tag && <span className={`${p.tagClass} text-xs font-normal ml-1`}>{p.tag}</span>}</h3>
              <p className="text-muted text-xs mb-3">{p.hint}</p>
              <pre className={CODE}>{p.code}</pre>
            </div>
          ))}
        </div>
        <p className="text-muted text-xs text-center mt-4">
          Hosted endpoint: free tools work with no key; add <span className="font-mono">Authorization: Bearer gtmcp_...</span> to unlock premium.
          Filesystem tools (scan_local, run_tests, query_db, stream_logs, http_request) need the local install.
        </p>
      </Section>

      {/* Tool table */}
      <Section
        alt
        title={`${TOOL_COUNT} tools — every one free on the local server`}
        lede={<>
          The table shows the local server (<span className="font-mono">npx @gatetest/mcp-server</span>).
          On the hosted endpoint, five tools work with no key
          (check_health, list_modules, get_badge, scan_url, scan_repo); hosted scans, AI fix/diagnose,
          and scan history need the key from the paid hosted endpoint.
        </>}
      >
        <div className="hidden sm:block overflow-x-auto">
          <table className="v2-table">
            <thead>
              <tr>
                <th>Tool</th>
                <th>What it does</th>
                <th className="text-center">Access</th>
              </tr>
            </thead>
            <tbody>
              {ALL_TOOLS.map((tool, i) => (
                <tr key={i}>
                  <td className="v2-mono whitespace-nowrap">{tool.name}</td>
                  <td>{tool.desc}</td>
                  <td className="text-center">
                    {tool.paid ? (
                      <span className={`inline-flex items-center gap-1 ${TAG} border border-accent/30 rounded-full px-2.5 py-0.5 text-xs font-semibold`}>
                        <LockIcon /> {tierPrice("mcp")}
                      </span>
                    ) : (
                      <span className={`inline-flex items-center gap-1 text-muted border border-border rounded-full px-2.5 py-0.5 text-xs font-semibold`}>
                        FREE
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {/* Under 640 px the three-column table is cut off with no scroll cue,
            so phones get one stacked card per tool. */}
        <ul className="sm:hidden flex flex-col gap-3 list-none p-0 m-0">
          {ALL_TOOLS.map((tool, i) => (
            <li key={i} className="card p-4">
              <div className="flex items-center justify-between gap-3 mb-1">
                <span className="v2-mono text-sm break-all">{tool.name}</span>
                {tool.paid ? (
                  <span className={`shrink-0 inline-flex items-center gap-1 ${TAG} border border-accent/30 rounded-full px-2.5 py-0.5 text-xs font-semibold`}>
                    <LockIcon /> {tierPrice("mcp")}
                  </span>
                ) : (
                  <span className="shrink-0 inline-flex items-center gap-1 text-muted border border-border rounded-full px-2.5 py-0.5 text-xs font-semibold">FREE</span>
                )}
              </div>
              <p className="text-muted text-sm">{tool.desc}</p>
            </li>
          ))}
        </ul>
      </Section>

      {/* Value props */}
      <Section>
        <div className="grid md:grid-cols-2 gap-6">
          {VALUE_PROPS.map((v) => (
            <div key={v.label} className="card p-6">
              <div className={`text-2xs font-bold uppercase tracking-widest text-muted mb-1`}>{v.label}</div>
              <h3 className="font-display font-bold text-lg mb-2 text-foreground">{v.title}</h3>
              <p className="text-muted text-sm">
                {v.items.map(([name, desc], i) => (
                  <span key={name}>
                    {i > 0 && <><br /><br /></>}
                    <strong className="text-foreground">{name}</strong> — {desc}
                  </span>
                ))}
              </p>
            </div>
          ))}
        </div>
      </Section>

      {/* FAQ */}
      <Section alt narrow title="FAQ">
        <div className="space-y-4">
          {FAQ.map((item, i) => (
            <div key={i} className="card p-5">
              <p className="font-semibold text-foreground mb-2">{item.q}</p>
              <p className="text-muted text-sm whitespace-pre-line">{item.a}</p>
            </div>
          ))}
        </div>
      </Section>

      {/* Bottom CTA */}
      <Section narrow>
        <div className="text-center">
          <h2 className="font-display text-3xl font-bold text-foreground mb-4">Ready?</h2>
          <p className="text-muted mb-8">
            Free on your machine: <span className="font-mono text-accent text-sm">npx -y @gatetest/mcp-server</span>.
            The hosted endpoint for web and mobile clients is described above.
          </p>
          <a href="#install" className="btn-cta inline-flex items-center px-6 py-3 text-sm font-semibold rounded-xl">Install free locally</a>
        </div>
      </Section>
    </main>
  );
}
