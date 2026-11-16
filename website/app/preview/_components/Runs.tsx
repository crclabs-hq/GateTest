import { APP_SLUG, appInstallUrl } from "../../lib/github-app-permissions";
import {
  ACTION_USES,
  CLI_QUICK_COMMAND,
  GITHUB_ACTION_MARKETPLACE_URL,
  NPM_CLI_URL,
  VSCODE_MARKETPLACE_URL,
  distribution,
} from "../../lib/distribution";
import { TOOL_COUNT } from "../../mcp/tools-data";

// The extension id is read back out of the one Marketplace URL definition
// (tests/github-app-identity.test.js forbids the literal anywhere else).
const VSCODE_EXTENSION_ID = new URL(VSCODE_MARKETPLACE_URL).searchParams.get("itemName") ?? "";

/**
 * Where the same engine runs. A table, because the reader is comparing
 * identifiers, not admiring cards. The App's slug and install URL come from
 * the one definition (src/core/github-app-permissions.js), never a literal.
 * The Action row is listed only while the Action is public
 * (distribution.actionPublic): a private repository is a 404 for a visitor.
 */
const ALL_ROWS = [
  { where: "GitHub App", id: `github.com/apps/${APP_SLUG}`, price: "free gate on every push", out: "commit status, PR comment", href: appInstallUrl() },
  { where: "GitHub Action", id: ACTION_USES, price: "free, public and private", out: "gate, SARIF, JUnit, baseline", href: GITHUB_ACTION_MARKETPLACE_URL },
  { where: "Terminal", id: CLI_QUICK_COMMAND, price: "free, runs on your machine, MIT", out: "verdict, exit code, JSON", href: NPM_CLI_URL },
  // "Nothing leaves the machine" is not said: the engine sends anonymous
  // module counts unless GATETEST_NO_TELEMETRY=1 (onboarding audit copy rule 9).
  { where: "VS Code / Open VSX", id: VSCODE_EXTENSION_ID, price: "free, runs on your machine", out: "findings in the Problems panel", href: VSCODE_MARKETPLACE_URL },
  { where: "AI agent (MCP)", id: "npx @gatetest/mcp-server", price: "free on your own keys", out: `${TOOL_COUNT} tools: scan, explain, fix, run tests, verify`, href: "/mcp" },
  { where: "GitLab / CircleCI / Bitbucket", id: "gatetest --ci-init gitlab | circleci | bitbucket", price: "free", out: "a complete pipeline file", href: "/quickstart" },
  { where: "Any live site", id: "gatetest --crawl https://example.com", price: "free preview, no repo", out: "headers, TLS, links, a11y, SEO per page", href: "/web" },
];

const ROWS = ALL_ROWS.filter((r) => r.where !== "GitHub Action" || distribution.actionPublic);

export function Runs() {
  return (
    <div className="overflow-x-auto">
      <table className="v2-table v2-table-stack">
        <thead>
          <tr>
            <th>Where</th>
            <th>Identifier</th>
            <th>Cost</th>
            <th>Output</th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map((r) => (
            <tr key={r.where}>
              <td data-label="Where" className="whitespace-nowrap"><a href={r.href} className="inline-flex min-h-6 items-center underline decoration-[var(--v2-line-strong)] underline-offset-4 hover:decoration-[var(--v2-fg)]">{r.where}</a></td>
              <td data-label="Identifier" className="v2-mono text-sm whitespace-nowrap">{r.id}</td>
              <td data-label="Cost" className="text-[var(--v2-muted)]">{r.price}</td>
              <td data-label="Output" className="text-[var(--v2-muted)]">{r.out}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
