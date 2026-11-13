/**
 * <HomeAgentTools> — the MCP tools section. Plain wording, one neutral card
 * style, token classes only. Groups follow the tool list in tools-data.ts:
 *
 * See the live page     — capture_screenshot, get_visual_diff, run_live_checks
 * Read production errors — get_production_errors (Sentry / Datadog / Rollbar)
 * Verify the fix        — verify_fix, a pass/fail re-scan of the changed files
 */

import { TOOL_COUNT } from "../mcp/tools-data";
import { TOTAL_MODULES } from "@/app/lib/module-count";

const CAPABILITIES = [
  {
    id: "live-page",
    label: "Live page",
    headline: "See the live page",
    problem: "AI agents write UI they never actually see.",
    solution:
      "capture_screenshot returns a real JPEG/PNG of the rendered page — nav, layout, font sizes, broken CTAs — so the agent can review its change the way a developer would in a browser tab.",
    tool: "capture_screenshot",
    code: `// Capture the rendered page — works with localhost too
capture_screenshot({
  url: "https://preview.your-site.example/pricing",
  width: 390  // mobile viewport
})
// → returns the page as an image`,
    when: "after every UI change",
  },
  {
    id: "errors",
    label: "Errors",
    headline: "Read production errors",
    problem: "AI agents guess what's broken instead of reading the real errors.",
    solution:
      "get_production_errors pulls your top errors from Sentry, Datadog, or Rollbar with file:line attribution. run_live_checks catches JS errors, console warnings, API timeouts, and CSP violations on any live URL — including localhost.",
    tool: "get_production_errors",
    code: `// Fix what production says is broken, first
get_production_errors({ source: "all" })
// → TypeError: cart is undefined | src/checkout.ts:44 | 412 occurrences

// Or check your local dev server right now
run_live_checks({ url: "https://preview.your-site.example" })
// → apiHealth: 2 broken, runtimeErrors: CSP violation on /dashboard`,
    when: "before deciding what to fix",
  },
  {
    id: "verify",
    label: "Verify",
    headline: "Verify the fix",
    problem: "AI agents claim “fixed” without re-checking anything.",
    solution:
      "verify_fix picks the scan modules relevant to your changed files, re-runs them in-process, and returns a hard ✅/❌ scoped to exactly what was edited. A pass/fail result scoped to exactly what was edited.",
    tool: "verify_fix",
    code: `// After editing — prove it actually worked
verify_fix({
  path: "/your/project",
  files: ["src/auth/session.ts"]  // exactly what you edited
})
// ✅ FIX VERIFIED — 0 error-severity findings remain
// ❌ NOT VERIFIED — secrets: hardcoded key still at line 14`,
    when: "after every code edit",
  },
];

export default function HomeAgentTools() {
  return (
    <section
      id="mcp-tools"
      className="py-24 px-6 border-t border-border bg-background"
    >
      <div className="mx-auto max-w-6xl">
        {/* Heading */}
        <div className="text-center mb-14">
          <span className="text-sm font-semibold text-accent uppercase tracking-wider">
            MCP tools for AI agents
          </span>
          <h2 className="text-3xl sm:text-4xl font-bold mt-4 mb-4 text-foreground">
            GateTest for coding agents
          </h2>
          <p className="text-muted text-lg max-w-3xl mx-auto">
            Scan the code, look at the live page, read production errors, verify
            the fix. {TOOL_COUNT} tools driven by the full {TOTAL_MODULES}-module
            engine, in Cursor, Windsurf, and any MCP agent.
          </p>
        </div>

        {/* Capability cards */}
        <div className="grid md:grid-cols-3 gap-6 mb-14">
          {CAPABILITIES.map((cap) => (
            <div
              key={cap.id}
              className="rounded-2xl border border-border bg-surface-solid p-6 flex flex-col min-w-0"
            >
              <span className="block mb-1.5 text-xs font-bold uppercase tracking-widest text-muted">
                {cap.label}
              </span>
              <h3 className="text-lg font-bold text-foreground mb-4">
                {cap.headline}
              </h3>

              {/* Problem */}
              <p className="text-sm text-muted line-through mb-3 leading-relaxed">
                {cap.problem}
              </p>

              {/* Solution */}
              <p className="text-sm text-foreground/90 leading-relaxed mb-5">
                {cap.solution}
              </p>

              {/* Code block */}
              <div className="mt-auto">
                <pre className="rounded-xl bg-surface-solid border border-border text-xs font-mono text-foreground/80 p-4 overflow-x-auto leading-relaxed whitespace-pre">
                  {cap.code}
                </pre>
                <p className="mt-3 text-xs text-muted">
                  <span className="font-semibold text-foreground">
                    Use {cap.when}
                  </span>
                </p>
              </div>
            </div>
          ))}
        </div>

        {/* Install strip */}
        <div className="rounded-2xl border border-border bg-surface-solid p-8 flex flex-col sm:flex-row items-start sm:items-center gap-6">
          <div className="flex-1">
            <h3 className="text-lg font-bold text-foreground mb-1">
              Add to your MCP client in 30 seconds
            </h3>
            <p className="text-sm text-muted">
              Works with any MCP-compatible AI — Cursor, Windsurf, Continue,
              Cline, and CLI agents. No account, no webhook, no infra. The engine
              runs in-process on your local filesystem.
            </p>
          </div>
          <div className="flex-shrink-0 w-full sm:w-auto min-w-0 max-w-full">
            <pre className="rounded-xl bg-background border border-border text-xs font-mono text-foreground/90 px-5 py-3 overflow-x-auto">
              <span className="text-muted select-none">$ </span>
              npx -y @gatetest/mcp-server
            </pre>
          </div>
        </div>
      </div>
    </section>
  );
}
