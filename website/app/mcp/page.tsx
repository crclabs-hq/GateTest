import type { Metadata } from "next";
import McpCheckoutButton from "./McpCheckoutButton";
import { ALL_TOOLS, TOOL_COUNT } from "./tools-data";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { SITE_URL, siteUrl } from "@/app/lib/site-url";
import { MarketingPage, Block } from "../components/marketing/MarketingPage";
import { CommandVisual } from "../components/marketing/visuals";
import { distribution, SOURCE_REPO_URL } from "@/app/lib/distribution";
import { PaidOnly } from "@/app/components/ScanCta";
import { readSalesState } from "@/app/lib/sales-state";
import { tierPrice } from "@/app/lib/format-price";
import { withDefaultOgImage } from "@/app/lib/seo/schema";

/** The hosted-endpoint button label: the price appears only while sales are open. */
function mcpButtonLabel(): string {
  return readSalesState() === "open" ? `Get the hosted endpoint — ${tierPrice("mcp")} →` : "Get the hosted endpoint";
}

/**
 * The price is a paid prompt: it is named in the metadata and the FAQ only while
 * the server sales switch is open (generateMetadata runs per request on the server).
 */
const saleOpen = () => readSalesState() === "open";

export function generateMetadata(): Metadata {
  const price = saleOpen() ? tierPrice("mcp") : null;
  return withDefaultOgImage({
    alternates: { canonical: siteUrl("/mcp") },
    title: price ? `GateTest MCP — Free Local Server, ${price} Hosted Endpoint` : "GateTest MCP — Free Local Server and Hosted Endpoint",
    description:
      `The full ${TOTAL_MODULES}-module GateTest engine inside Cursor, Windsurf, and any MCP-compatible AI client — 100% free on your own machine. ${price ? `${price} adds` : "A hosted endpoint adds"} the hosted endpoint for web/mobile AI clients plus hosted scan history.`,
    openGraph: {
      title: `GateTest MCP — The ${TOTAL_MODULES}-Module Engine in Your Editor`,
      description:
        `GateTest for coding agents: scan the code, look at the live page, read production errors, verify the fix. All ${TOOL_COUNT} tools are free on your machine. ${price ? `${price} for` : "A hosted endpoint is available for"} web/mobile AI clients + hosted history.`,
      url: "/mcp",
    },
  });
}

// The local install is the standard MCP `mcpServers` config block — every
// stdio-capable client (CLI agents, Cursor, Windsurf, Cline, Zed, desktop
// apps) accepts this shape, so no client is named (public copy never names
// an AI vendor — tests/public-copy-vendor-neutral.test.js).
const LOCAL_SERVER_CONFIG = `{ "mcpServers": { "gatetest": { "command": "npx", "args": ["-y", "@gatetest/mcp-server"] } } }`;

function buildFaq(price: string | null) {
  return [
    {
      q: "What's free?",
      a: `The entire local server. Every tool — full-suite scans, screenshots, production errors, run_tests, fix_issue — runs 100% free on your own machine via npx @gatetest/mcp-server (AI tools use your own AI provider key). The ${price ? `${price} ` : "hosted-endpoint "}key unlocks the HOSTED endpoint: use GateTest from your AI client on web/mobile or locked-down machines where you can't run npm, plus hosted scan history. On the hosted endpoint, check_health, list_modules, get_badge, scan_url, and scan_repo work with no key at all.`,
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
}

const INSTALL_PATHS = [
  {
    title: "Web & mobile AI clients",
    tag: "zero install",
    hint: "Your AI client's settings → connectors / remote MCP servers → add this URL",
    code: `URL: ${SITE_URL}/api/mcp`,
  },
  {
    title: "Local install (CLI agents & editors)",
    tag: `full ${TOOL_COUNT} tools`,
    hint: "Add to your MCP client's config — unlocks scan_local, run_tests, query_db, stream_logs",
    code: LOCAL_SERVER_CONFIG,
  },
  {
    title: "Cursor / Windsurf / Cline / Zed",
    tag: "",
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

export default function McpPage() {
  const FAQ_PLAIN = buildFaq(saleOpen() ? tierPrice("mcp") : null).map((f) => ({ q: f.q, a: f.a }));
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "MCP server" }]}
      hero={{
        scene: "platform",
        badge: "MCP server",
        title: "GateTest inside your coding agent.",
        lede: `Scan the code, look at the live page, read production errors and verify the fix. The ${TOTAL_MODULES}-module scanner plus ${TOOL_COUNT} tools in all, 100% free on your own machine.`,
        audience: "developers using Cursor, Windsurf or any MCP-compatible agent who want the agent to run the gate itself.",
        primaryNode: (
          <a href="#install" className="btn-cta">Install free locally</a>
        ),
        secondary: { label: `See the ${TOOL_COUNT} tools`, href: "#tools" },
        buy: { tier: "mcp", label: "Get hosted access" },
        visual: (
          <CommandVisual
            title="Free · every tool · your machine, your keys"
            lines={[
              { kind: "p", text: "npx -y @gatetest/mcp-server" },
              { kind: "d", text: "# or, in your MCP client's config:" },
              { text: LOCAL_SERVER_CONFIG },
            ]}
            caption="The local server is the product's front door. It stays free."
          />
        ),
      }}
      proof={{
        figures: [
          { value: TOOL_COUNT, label: "tools, every one free on the local server" },
          { value: TOTAL_MODULES, label: "modules behind scan_local" },
          { value: "0", label: "accounts or keys needed to run the local server" },
        ],
        source: <>Tool names and the count are read from the server&apos;s own tool list (<span className="mk-mono">mcp/tools-data.ts</span>).</>,
      }}
      faq={FAQ_PLAIN}
      closing={{
        title: "Ready?",
        body: "Free on your machine with one command. The hosted endpoint for web and mobile clients is described above.",
        primary: { label: "Install free locally", href: "#install" },
        secondary: { label: "How the scan works", href: "/how-it-works" },
        buy: { tier: "mcp", label: "Get hosted access" },
      }}
    >
      <Block title="What an agent can do with it">
        <div className="mk-glass mk-feat" data-cols="2">
          {VALUE_PROPS.map((v) => (
            <div key={v.label}>
              <h3>{v.title}</h3>
              <ul className="mk-prose" style={{ paddingLeft: "1.1em", marginTop: 12, fontSize: 15.5 }}>
                {v.items.map(([name, desc]) => (
                  <li key={name}><b className="mk-mono" style={{ fontSize: 14 }}>{name}</b> {desc}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </Block>

      <Block id="install" title="Install anywhere, in 30 seconds" lede="The free local server runs in any MCP client on your machine. The hosted endpoint, for web and mobile clients, is a separate paid option: its availability is stated below.">
        <div className="mk-grid">
          <div className="mk-glass mk-card">
            <span className="mk-mono">{INSTALL_PATHS[0].tag}</span>
            <h3>{INSTALL_PATHS[0].title}</h3>
            <p>{INSTALL_PATHS[0].hint}</p>
            <pre className="mk-mono" style={{ fontSize: 13, whiteSpace: "pre-wrap", overflowWrap: "anywhere", marginTop: 12 }}>{INSTALL_PATHS[0].code}</pre>
          </div>
          <div className="mk-glass mk-card">
            {distribution.actionPublic && <span className="mk-mono">one-click</span>}
            <h3>Desktop AI apps</h3>
            {/* The bundle is a release asset of the Action's repository: offered only once it is public. */}
            {distribution.actionPublic && (
              <p>
                Desktop apps that take .mcpb bundles: download it, double-click it.{" "}
                <a href={`${SOURCE_REPO_URL}/releases/download/v1.1.3/gatetest.mcpb`}>Download gatetest.mcpb</a>
              </p>
            )}
            <p>{distribution.actionPublic ? "Or paste" : "Paste"} into the app&apos;s MCP config:</p>
            <pre className="mk-mono" style={{ fontSize: 13, whiteSpace: "pre-wrap", overflowWrap: "anywhere", marginTop: 12 }}>{`{ "mcpServers": { "gatetest": { "url": "${SITE_URL}/api/mcp" } } }`}</pre>
          </div>
          {INSTALL_PATHS.slice(1).map((p) => (
            <div key={p.title} className="mk-glass mk-card">
              {p.tag && <span className="mk-mono">{p.tag}</span>}
              <h3>{p.title}</h3>
              <p>{p.hint}</p>
              <pre className="mk-mono" style={{ fontSize: 13, whiteSpace: "pre-wrap", overflowWrap: "anywhere", marginTop: 12 }}>{p.code}</pre>
            </div>
          ))}
        </div>
        <p className="mk-src">
          Hosted endpoint: free tools work with no key; add <span className="mk-mono">Authorization: Bearer gtmcp_...</span> to unlock the premium tools.
          Filesystem tools (scan_local, run_tests, query_db, stream_logs, http_request) need the local install.
        </p>
      </Block>

      <Block id="tools" title={`${TOOL_COUNT} tools, every one free on the local server`} lede="The table shows the local server. On the hosted endpoint, five tools work with no key (check_health, list_modules, get_badge, scan_url, scan_repo); hosted scans, AI fix and scan history need the key from the hosted endpoint.">
        <div className="hidden sm:block overflow-x-auto mk-glass mk-tbl-wrap" role="region" tabIndex={0} aria-label="MCP tools">
          <table className="mk-tbl">
            <thead><tr><th scope="col">Tool</th><th scope="col">What it does</th><th scope="col">Access</th></tr></thead>
            <tbody>
              {ALL_TOOLS.map((tool, i) => (
                <tr key={i}>
                  <td className="mk-mono" style={{ whiteSpace: "nowrap" }}>{tool.name}</td>
                  <td>{tool.desc}</td>
                  <td>{tool.paid ? "Hosted key" : "Free"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {/* Under 640 px the three-column table is cut off with no scroll cue,
            so phones get one stacked card per tool. */}
        <ul className="sm:hidden flex flex-col gap-3 list-none p-0 m-0">
          {ALL_TOOLS.map((tool, i) => (
            <li key={i} className="mk-glass mk-card">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 6 }}>
                <span className="mk-mono" style={{ margin: 0 }}>{tool.name}</span>
                <span className="mk-mono" style={{ margin: 0 }}>{tool.paid ? "Hosted key" : "Free"}</span>
              </div>
              <p>{tool.desc}</p>
            </li>
          ))}
        </ul>
      </Block>

      <Block title="Hosted endpoint" lede="Can't run npm, or want GateTest inside your AI client on web and mobile? The hosted endpoint runs the scans for you and keeps your scan history.">
        <PaidOnly>
          <p className="mk-prose"><b>{tierPrice("mcp").replace("/mo", "")}</b> / month. Cancel anytime. The API key is emailed when checkout completes. The local server stays free forever.</p>
        </PaidOnly>
        <div style={{ marginTop: 16 }}><McpCheckoutButton label={mcpButtonLabel()} /></div>
      </Block>
    </MarketingPage>
  );
}
