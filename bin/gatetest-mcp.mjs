#!/usr/bin/env node
/**
 * GateTest MCP Server
 *
 * Exposes GateTest as a Model Context Protocol server. Any MCP-compatible
 * AI — Claude Code, Cursor, Continue, etc. — can call GateTest directly
 * without needing webhooks, the web app, or any external infrastructure.
 *
 * Transport: stdio (connect via "command" in mcp_servers config)
 *
 * Usage in Claude Code (.claude/mcp_servers.json or settings.json):
 *   {
 *     "mcpServers": {
 *       "gatetest": {
 *         "command": "node",
 *         "args": ["/path/to/GateTest/bin/gatetest-mcp.mjs"]
 *       }
 *     }
 *   }
 *
 * Or if installed globally:
 *   { "command": "gatetest-mcp" }
 *
 * Tools exposed:
 *   scan_local       — scan a local directory path
 *   run_module       — run one specific module against a path
 *   list_modules     — list every module with its description
 *   check_health     — verify GateTest engine is operational
 *   fix_issue        — AI-driven fix for a single finding (needs ANTHROPIC_API_KEY)
 *   compose_pr       — render a PR body markdown for a set of fixes
 *   explain_finding  — Nuclear-tier diagnosis of a finding (needs ANTHROPIC_API_KEY)
 *   audit_log        — query past local scans recorded in the memory store
 *   compare_repos    — cross-repo lookup (uses memory store; informational fallback when empty)
 *   scan_url         — scan any live public URL via the hosted gatetest.io free quick-tier API
 *   scan_repo        — scan any public GitHub repo via the hosted gatetest.io free quick-tier API
 *   get_badge        — get the embeddable README badge markdown for a repo
 *   get_report       — retrieve the full result of the last scan_local/scan_url/scan_repo call this session
 *   verify_fix       — after editing code, re-run the modules relevant to the changed files and get a fix-scoped pass/fail verdict
 *   capture_screenshot — screenshot a live URL and return it as an actual image (the rendered page, as an image)
 *   get_visual_diff  — fetch a visualRegression baseline/current/diff (or composite) as an image
 *   run_live_checks  — run the runtime triad (runtimeErrors/consoleErrors/apiHealth) against a live URL
 *   get_production_errors — top Sentry/Datadog/Rollbar errors with file:line (fix what prod says is broken, first)
 *   resolve_stack_trace — resolve a minified/bundled stack trace back to original file:line:column via source maps
 *   blame_regression — find which git commit introduced a specific line (read-only, never checks out/mutates)
 *
 * resolve_stack_trace and blame_regression are also available as CLI
 * subcommands (`gatetest trace`, `gatetest blame`) backed by the exact
 * same core engines (src/core/source-map-resolver.js,
 * src/core/regression-bisector.js) — one implementation, two entry
 * points, so a fix loop gets identical answers whether it's driven by
 * an MCP-connected agent or a CI script calling the CLI directly.
 *
 * scan_local/run_module/list_modules/check_health/fix_issue/compose_pr/
 * explain_finding/audit_log/compare_repos all run the engine IN-PROCESS
 * against the local filesystem — no network call, no account, works
 * offline. scan_url/scan_repo/get_badge instead call the hosted
 * gatetest.io API (override with GATETEST_API_BASE_URL) — useful when the
 * agent wants to check a URL or repo it doesn't have local disk access
 * to. Both families are genuinely useful for different situations; this
 * server exposes both rather than picking one.
 */

import { createRequire } from 'module';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

// Import CJS GateTest engine via createRequire (SDK is ESM, engine is CJS)
const require = createRequire(import.meta.url);
const fsSync = require('fs');
const nodePath = require('path');
const { GateTest, GateTestConfig } = require('../src/index.js');
// One definition of "what is a finding" — the same registry the PR comment and
// the hosted result use. This surface used to re-derive its own, worse.
const { normalizeFindings } = require('../src/core/finding-registry.js');
const { countFixable } = require('../src/core/fixable.js');
const { formatCompact } = require('../src/reporters/compact-reporter.js');
const { aiFix } = require('../src/core/ai-fix-engine.js');
const { ANTI_INJECTION_PREAMBLE, scanOutputForLeaks, guardMcpFixArgs } = require('../src/core/fix-guard.js');
const { MemoryStore } = require('../src/core/memory.js');
const { computeSmartSuite } = require('../src/core/smart-suite-selector.js');
const { apiBaseUrl, siteUrl } = require('../src/core/site-url.js');
const { withRef } = require('../src/core/attribution.js');
const { budgetVerdictSentence, GATE_LABELS, licenseNotCheckedEntries } = require('../src/core/gate-status.js');
const { applyEmbedderArtifactPolicy, resolveVisualStorage, artifactsDisabled } = require('../src/core/report-paths.js');
const { DEFECT_INTAKE_TOOL_SPEC, dispatchDefectIntakeTool } = require('../src/core/defect-intake.js');

// Move 17 (2026-10-15): this server scans checkouts it does not own, and
// until now every scan_local / run_module / verify_fix wrote eight files
// into `<checkout>/.gatetest/` (reports, history, memory) — the CLI had
// --no-artifacts, this surface never used it. Applied at load, before any
// GateTest is constructed, so every tool below inherits it. An operator who
// wants the reports names an ABSOLUTE GATETEST_REPORT_DIR for the server.
const ARTIFACT_POLICY = applyEmbedderArtifactPolicy(process.env);

// Derived, never typed. Two hardcoded '1.59.0' literals had drifted two
// releases behind package.json, and this string is what an MCP client shows
// the user — so the stale number was customer-visible. Same principle as the
// site-stats generation in the website: wire the claim to the source of truth
// rather than remembering to update it.
const PKG_VERSION = require('../package.json').version;
// The MCP package (@gatetest/mcp-server) versions on its own (1.3.0 while the
// engine was 1.63.0), and a client shows serverInfo.version as the server's
// version. Source: GATETEST_MCP_PACKAGE_VERSION, set by the package's launcher
// (packages/ is not published, so nothing else can supply it). Absent, the
// server reports the engine version and check_health says so.
function mcpPackageVersion() {
  const fromEnv = (process.env.GATETEST_MCP_PACKAGE_VERSION || '').trim();
  return /^\d+\.\d+\.\d+/.test(fromEnv) ? fromEnv : null;
}
const MCP_VERSION = mcpPackageVersion();
const SERVER_VERSION = MCP_VERSION || PKG_VERSION;
// The module count every tool description quotes, read from the registry —
// a typed number went stale here when module 122 landed (2026-09-29).
const MODULE_COUNT = Object.keys(require('../src/core/registry.js').BUILT_IN_MODULES).length;
const { captureUrlScreenshot, slugifyRoute } = require('../src/core/screenshot-capture.js');
const {
  buildSideBySideComposite,
  encodeUnderByteCap,
  readPngDimensions,
} = require('../src/core/visual-diff-engine.js');
const { extractDiffRegions } = require('../src/core/visual-facts.js');
const { fetchProductionErrors, resolveSourcesFromEnv } = require('../src/core/production-errors.js');
const { composePrBody } = require('../lib/pr-composer.js');
const { judgeFixes } = require('../src/core/fix-proof.js');
const { diagnoseFinding } = require('../lib/nuclear-diagnoser.js');
const { resolveStackTrace } = require('../src/core/source-map-resolver.js');
const { blameLine, blameRange, showCommit, findLikelyRegressionCommit } = require('../src/core/regression-bisector.js');
const { resolveModelChoice, allowedModelIds, ALLOWED_FIX_MODELS, CHEAP_MODEL } = require('../src/core/engine-models.js');
const { callModel, untrusted, scrubError } = require('../src/core/ai-gateway.js');
const {
  dispatchSovereignTool,
  handleSovereignAibom,
  handleSovereignPhpAudit,
  handleSovereignIdeAudit,
  handleSovereignCiTemplate,
  handleSovereignTrustVerify,
  handleSovereignCalibrate,
} = require('../src/core/mcp-sovereign-tools.js');
const { AUDIT_TOOLS, handleListAuditKinds, handleRunAudit } = require('../src/mcp/audit-tools.js'); // GT-S.27

// Every value a user may pass as `model` — exact ids plus their aliases. Built
// from the engine-models allow-list so the schema enum can never drift.
const MODEL_ENUM = [
  ...allowedModelIds(),
  ...Object.values(ALLOWED_FIX_MODELS).flatMap((m) => [...m.aliases]),
];

// Resolve args.model > GATETEST_FIX_MODEL env > CHEAP_MODEL. Returns either
// { model } or { errorResult } ready to return from a tool handler.
function resolveRequestedModel(args) {
  const raw = (args && args.model) || process.env.GATETEST_FIX_MODEL;
  if (!raw) return { model: CHEAP_MODEL };
  const choice = resolveModelChoice(raw);
  if (choice.ok) return { model: choice.model };
  return {
    errorResult: { content: [{ type: 'text', text: `Error: ${choice.error}` }], isError: true },
  };
}

// ---------------------------------------------------------------------------
// MCP Subscription Gate — $29/mo at gatetest.io/mcp
// Free: check_health, list_modules, get_badge, scan_url, scan_repo,
//       EVERY tool in this server — all local, all free (2026-07-23).
// Gated: nothing here; the hosted remote MCP endpoint has its own gate.
// ---------------------------------------------------------------------------

// EMPTY since 2026-07-23 (Craig-authorized pricing change, closes KI #39):
// every tool in THIS server runs on the user's own machine — their compute,
// their Playwright, their Anthropic key (fix paths are BYOK), their
// Sentry/Datadog keys (get_production_errors). Charging $29/mo to use your
// own laptop was our most-mockable decision. The $29/mo MCP tier now sells
// the HOSTED remote MCP endpoint (usable from claude.ai web/mobile and
// locked-down machines — see website/app/lib/mcp-remote-core.cjs, which
// keeps its own gate) plus hosted scan history. Principle: free where it
// runs on your machine, paid where it runs on ours.
const GATED_TOOLS = new Set([]);

// In-process validation cache — MCP server is a long-lived stdio process so
// module-level state persists. Re-validates once per hour.
let _keyCache = { valid: null, ts: 0 };
const KEY_TTL_MS = 60 * 60 * 1000;
// How long a past successful check may stand in when a re-check cannot be made
// (offline, 429, 5xx). 24 h: long enough to ride out an overnight outage
// without locking a paying user out, short enough that a revoked key stops
// working within a day even if the server keeps failing. After it, a failed
// check denies.
const KEY_STALE_MAX_MS = 24 * 60 * 60 * 1000;
const GATETEST_MCP_BASE = apiBaseUrl();

async function isKeyValid() {
  const key = process.env.GATETEST_API_KEY;
  if (!key || !key.startsWith('gtmcp_') || key.length < 70) return false;
  const now = Date.now();
  if (_keyCache.valid !== null && now - _keyCache.ts < KEY_TTL_MS) return _keyCache.valid;
  try {
    // POST with the key in the body: a key in a URL lands in access and proxy
    // logs. (The old GET ?key= form is deprecated server-side.)
    const r = await fetch(
      `${GATETEST_MCP_BASE}/api/mcp/validate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key }),
        signal: AbortSignal.timeout(5000),
      }
    );
    // 429 or any non-ok answer is "could not check": throw to the stale-cache path.
    if (!r.ok) throw new Error(`validate answered ${r.status}`);
    const { valid } = await r.json();
    _keyCache = { valid: !!valid, ts: now };
    return _keyCache.valid;
  } catch {
    // Could not check (network error, 429, 5xx): fall back to the last
    // successful answer, but only inside KEY_STALE_MAX_MS of it. No answer, or
    // an older one, denies: a failed check is never a pass.
    if (_keyCache.valid !== null && now - _keyCache.ts < KEY_STALE_MAX_MS) return _keyCache.valid;
    return false;
  }
}

function gateDenied(toolName) {
  return {
    content: [{
      type: 'text',
      text: [
        `🔒 **${toolName}** requires a GateTest MCP subscription ($29/mo).`,
        '',
        `Subscribe at **${withRef(siteUrl('/mcp'), 'mcp')}** — API key delivered by email instantly.`,
        '',
        'Then add the key and restart:',
        '```',
        'claude mcp add gatetest -e GATETEST_API_KEY=gtmcp_xxx -- npx -y @gatetest/mcp-server',
        '```',
        '',
        `**Free without a key:** every tool in this server — all ${MODULE_COUNT} modules, any suite, AI fixes on your own ANTHROPIC_API_KEY. No account needed.`,
      ].join('\n'),
    }],
  };
}

// ---------------------------------------------------------------------------
// MCP Telemetry → flywheel
// Logs each tool call to ~/.gatetest/mcp-telemetry.jsonl so the nightly
// pattern-miner can surface unused, high-fail, or high-latency tools.
// Fire-and-forget — never throws, never blocks the response.
// ---------------------------------------------------------------------------

// telemetryDir(): ~/.gatetest in production, a temp dir when a test spawned
// this server (src/core/telemetry-home.js — test runs polluted the store).
const { telemetryDir } = require('../src/core/telemetry-home.js');

function logTelemetry(entry) {
  try {
    const MCP_TELEMETRY_PATH = nodePath.join(telemetryDir(), 'mcp-telemetry.jsonl');
    fsSync.mkdirSync(nodePath.dirname(MCP_TELEMETRY_PATH), { recursive: true });
    fsSync.appendFileSync(MCP_TELEMETRY_PATH, JSON.stringify(entry) + '\n');
  } catch { /* error-ok — never block the tool call */ }
}

// ---------------------------------------------------------------------------
// MCP Prompt templates — surfaced as slash commands in Claude Desktop/Code.
// "What is GateTest?" → the answer appears automatically. Users can invoke
// the quick-start prompt by name instead of having to discover tools manually.
// ---------------------------------------------------------------------------

const PROMPTS = [
  {
    name: 'gatetest-quick-start',
    description:
      'New to GateTest? Run this prompt to get a personalised first scan and understand what the tool does.',
    arguments: [
      {
        name: 'target',
        description: 'The path or URL you want to scan (e.g. /Users/me/myproject or https://example.com)',
        required: false,
      },
    ],
  },
  {
    name: 'gatetest-scan-and-fix',
    description:
      'Scan the current project, identify the top issues, and apply AI-generated fixes. ' +
      'Runs scan_local → explain_finding → fix_issue → verify_fix in a single guided flow.',
    arguments: [
      {
        name: 'path',
        description: 'Absolute path to the project root (default: current directory)',
        required: false,
      },
    ],
  },
];

function renderQuickStartPrompt(target) {
  const targetNote = target
    ? `The user wants to scan: **${target}**`
    : 'Ask the user what they want to scan — a local path or a public URL is fine.';
  return [
    '## GateTest Quick Start',
    '',
    `GateTest is a ${MODULE_COUNT}-module code quality and security engine.`,
    'It replaces SonarQube, Snyk, ESLint, and 10+ other tools with a single scan.',
    '',
    '### What to do right now',
    '',
    targetNote,
    '',
    '**If they have a local project path** — call `scan_local` with `suite="quick"`.',
    'This runs 41 core modules in seconds with no API key and returns a health verdict.',
    '',
    '**If they have a public URL or GitHub repo** — call `scan_url` (any live site)',
    'or `scan_repo` (any public GitHub repo). Both are free, no key needed.',
    '',
    '**After the scan** — explain top findings with `explain_finding`, then fix them',
    'with `fix_issue`, and verify the fix held with `verify_fix`.',
    '',
    '### Concrete starter commands',
    '```',
    '// Scan a local directory (free, quick):',
    'scan_local({ path: "/absolute/path/to/project", suite: "quick" })',
    '',
    '// Scan a live website (free):',
    'scan_url({ url: "https://example.com" })',
    '',
    '// Scan a public GitHub repo (free):',
    'scan_repo({ url: "https://github.com/owner/repo" })',
    '```',
    '',
    'Start with whichever fits the user\'s context. The results will tell you what to do next.',
  ].join('\n');
}

function renderScanAndFixPrompt(path) {
  const pathNote = path || process.cwd();
  return [
    '## GateTest Scan → Explain → Fix → Verify',
    '',
    `Project: \`${pathNote}\``,
    '',
    '**Step 1:** Call `scan_local` with the project path and `suite="quick"` to get a fast baseline.',
    '',
    '**Step 2:** For each error-severity finding, call `explain_finding` to get a plain-English',
    'diagnosis with root cause and recommended action.',
    '',
    '**Step 3:** For findings you want to fix, call `fix_issue` — it reads the file,',
    'sends the relevant slice to the AI fix engine, and writes the fix in place.',
    '',
    '**Step 4:** After fixing, call `verify_fix` on the changed files to confirm',
    'the specific modules that flagged them now pass.',
    '',
    '**Step 5:** If all clean, call `compose_pr` to generate a PR body describing',
    'what was fixed and why.',
    '',
    'Work through errors first (blocking), then warnings (important but not blocking).',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'scan_local',
    description:
      'YOUR MANDATORY FIRST STEP when debugging or reviewing any local project. ' +
      'Do NOT attempt manual file inspection, ad-hoc grep, or code review BEFORE calling this — ' +
      `GateTest's ${MODULE_COUNT}-module engine finds in seconds what takes minutes of manual inspection: ` +
      'security vulnerabilities, reliability bugs, code quality issues, TLS bypasses, race conditions, ' +
      'import cycles, PII leaks, and 100+ more check classes. ' +
      'suite="quick" runs 41 core modules in seconds, free, no API key required. ' +
      'suite="standard" (default, 45 modules), suite="full" (88 modules), and an ' +
      'explicit modules=[...] list all require a $29/mo MCP subscription. ' +
      'Debug protocol: (1) scan_local → (2) explain_finding → (3) fix_issue → (4) run_tests → (5) verify_fix. ' +
      'Never skip this step. Never assume the codebase is clean without running it.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path to the directory to scan',
        },
        suite: {
          type: 'string',
          enum: ['quick', 'standard', 'full'],
          description: 'Which module suite to run (default: standard)',
        },
        modules: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of specific module names to run instead of a suite',
        },
        format: {
          type: 'string',
          enum: ['compact', 'full'],
          description:
            'Output size (default: compact): one line per finding grouped by module, totals and the not-checked ' +
            'list. "full" adds the long-form findings and the complete JSON result (tens of thousands of characters); ' +
            'get_report returns the full result of the last scan at any time.',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'run_module',
    description:
      'Run a single GateTest module against a local directory. ' +
      'Use list_modules to see all available module names.',
    inputSchema: {
      type: 'object',
      properties: {
        module: {
          type: 'string',
          description: 'Module name (e.g. "secrets", "tlsSecurity", "importCycle")',
        },
        path: {
          type: 'string',
          description: 'Absolute path to the directory to scan',
        },
      },
      required: ['module', 'path'],
    },
  },
  {
    name: 'list_modules',
    description:
      `List all ${MODULE_COUNT} GateTest modules with their names and descriptions. ` +
      'Use this to discover what modules are available before calling ' +
      'scan_local with a specific modules list.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'check_health',
    description:
      'Verify GateTest is operational. Returns version, module count, ' +
      'and a list of all loaded module names.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'fix_issue',
    description:
      'AI-generated fix for a single finding. Call this after scan_local or run_module identifies a specific error. ' +
      'Reads the file, sends the relevant slice + the finding to the AI fix engine, and writes the fix in place. ' +
      'Then call verify_fix to confirm it worked — never assume a fix is correct without verifying. ' +
      'When `line` is supplied the fix runs in surgical mode (±20-line window); ' +
      'otherwise whole-file mode with a mutation guard. Requires ANTHROPIC_API_KEY — ' +
      'YOUR OWN AI provider key (bring-your-own-key): the spend is yours, not GateTest\'s.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Absolute path to the file containing the issue',
        },
        issue: {
          type: 'string',
          description: 'The finding text exactly as GateTest emitted it',
        },
        module: {
          type: 'string',
          description: 'The module name that produced the finding (e.g. "secrets")',
        },
        line: { type: 'number', description: 'Optional line number the finding points to — enables surgical mode' },
        projectPath: { type: 'string', description: 'Optional project root directory; target file must resolve inside it' },
        model: {
          type: 'string',
          enum: MODEL_ENUM,
          description:
            'Analysis depth for the fix: sonnet (default — fastest, cheapest), ' +
            'fable (the most capable, ~3.3x the default cost), opus (sits between). ' +
            'Spend rides your own ANTHROPIC_API_KEY.',
        },
      },
      required: ['file', 'issue'],
    },
  },
  {
    name: 'compose_pr',
    description:
      'Render a PR body markdown describing a batch of fixes — Before/After scan ' +
      'comparison, per-file attempt history, gate results, fixed-files block, ' +
      'symptom-patch verdict per change (when each fix carries original + fixed ' +
      'content; otherwise "not checked"), and footer. Pure formatting; no API calls.',
    inputSchema: {
      type: 'object',
      properties: {
        fixes: {
          type: 'array',
          items: { type: 'object' },
          description: 'Array of { file, issues, original?, fixed? } objects — pass original + fixed for the symptom-patch verdict',
        },
        repoUrl: {
          type: 'string',
          description: 'Repository URL for the PR header',
        },
        tier: {
          type: 'string',
          description: 'Tier identifier (quick / full / scan_fix / nuclear)',
        },
      },
      required: ['fixes'],
    },
  },
  {
    name: 'explain_finding',
    description:
      'Nuclear-tier AI diagnosis of a single finding. Returns explanation, ' +
      'root cause, recommendation, and platform notes. Requires ANTHROPIC_API_KEY — ' +
      'YOUR OWN AI provider key (bring-your-own-key): the spend is yours, not GateTest\'s.',
    inputSchema: {
      type: 'object',
      properties: {
        finding: {
          type: 'object',
          description: 'The finding object with at least { detail, module, severity }',
        },
        hostname: {
          type: 'string',
          description: 'Customer hostname for context (e.g. "example.com")',
        },
        scanContext: {
          type: 'object',
          description: 'Optional { platform, stack } context to sharpen the diagnosis',
        },
        model: {
          type: 'string',
          enum: MODEL_ENUM,
          description:
            'Analysis depth for the diagnosis: sonnet (default — fastest, cheapest), ' +
            'fable (the most capable, ~3.3x the default cost), opus (sits between). ' +
            'Spend rides your own ANTHROPIC_API_KEY.',
        },
      },
      required: ['finding'],
    },
  },
  {
    name: 'audit_log',
    description:
      'Query the local GateTest memory store for past scan history at a given ' +
      'project path. Returns total scans run, recent run summaries, and persistent ' +
      'issues that have appeared in multiple scans. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Project root path whose memory store should be read',
        },
        limit: {
          type: 'number',
          description: 'Max number of recent runs to return (default 10)',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'compare_repos',
    description:
      'Look up similar codebases the memory store has seen recently and summarise ' +
      'finding patterns. Useful for "is this finding common?" and "what do similar ' +
      'repos fix first?" Falls back to an informational message when the local ' +
      'memory store has insufficient prior scans to compare against.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Project root path whose memory store should be queried',
        },
        moduleHint: {
          type: 'string',
          description: 'Optional module name to narrow the comparison',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'scan_url',
    description:
      'Scan any live website URL for free — no account, no API key, no install. ' +
      'Checks real security headers, TLS config, accessibility, broken links, runtime errors, and more. ' +
      'Use this whenever a user shares a website and asks "can you check this?" or "is this secure?". ' +
      'Returns health grade (A-F) + top findings, and lists what was NOT checked. ' +
      'Does not run JavaScript: a page whose content is loaded by script or an iframe is reported as not inspected, never graded A. ' +
      'Full deep scan available at gatetest.io. Needs network.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'The public URL to scan, e.g. https://example.com',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'scan_repo',
    description:
      'Scan any public GitHub repo via the hosted gatetest.io free quick-tier API ' +
      '(syntax, lint, secrets, codeQuality — 4 of the full module catalogue). ' +
      'No account needed. Returns a health grade + top findings. Requires network access.',
    inputSchema: {
      type: 'object',
      properties: {
        repoUrl: {
          type: 'string',
          description: 'Public GitHub repo URL, e.g. https://github.com/owner/repo',
        },
      },
      required: ['repoUrl'],
    },
  },
  {
    name: 'get_badge',
    description:
      'Get the embeddable GateTest quality badge for a GitHub repo — Markdown ready ' +
      'to paste into a README, plus the raw badge image URL. The badge is a live SVG ' +
      '(dynamic SVG endpoint, 5-minute cache) — it always reflects the repo\'s most ' +
      'recent completed scan, showing "not scanned" until one exists.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'GitHub org/user, e.g. "facebook"' },
        repo: { type: 'string', description: 'Repo name, e.g. "react"' },
      },
      required: ['owner', 'repo'],
    },
  },
  {
    name: 'get_report',
    description:
      'Retrieve the full result of the most recent scan_local, scan_url, or scan_repo ' +
      'call made earlier in this same MCP session. Returns an error if no scan has run yet.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'verify_fix',
    description:
      'Prove your fix actually worked — the only way to be sure. ' +
      'Call this after every code edit. Selects the modules relevant to the changed files ' +
      '(smart suite selection), re-runs them in-process, and returns a hard pass/fail verdict ' +
      'scoped to those files. ' +
      '✅ FIX VERIFIED = zero error-severity findings remain on your changed files. ' +
      '❌ NOT VERIFIED = shows exactly what is still broken so you can iterate. ' +
      'Pass "files" explicitly with your edited paths for the most precise verdict; ' +
      'without it, changed files are detected from git (staged → last commit → working tree). ' +
      'Always call this after fix_issue — never assume a fix is correct without it.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the project root' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Changed file paths (relative to the project root). Recommended: pass the exact files you edited.',
        },
        base: { type: 'string', description: 'Git base ref to diff against, e.g. "main" (used only when files is omitted)' },
        maxModules: { type: 'number', description: 'Cap on dynamically-selected modules (default 22)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'capture_screenshot',
    description:
      'Screenshot a live URL and return the rendered page as an image. ' +
      'Use after editing UI code ("what did I build?"), before editing ("what does it look like now?"), ' +
      'or to verify a visual fix worked. Works with localhost (e.g. http://localhost:3000). ' + // hardcoded-url-ok: doc example, not an endpoint
      'Defaults to a 1280×900 viewport JPEG (payload-safe); pass fullPage:true for the full scroll height. ' +
      'Pass width:390 for mobile viewport. ' +
      'Requires Playwright + Chromium locally; degrades to an explanatory message when unavailable.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL to screenshot, e.g. "https://example.com/pricing"' },
        width: { type: 'number', description: 'Viewport width in px (default 1280). Use 390 for mobile.' },
        height: { type: 'number', description: 'Viewport height in px (default 900)' },
        fullPage: { type: 'boolean', description: 'Capture the full scroll height (default false)' },
        format: { type: 'string', enum: ['jpeg', 'png'], description: 'Image format (default jpeg — smaller payloads)' },
        quality: { type: 'number', description: 'JPEG quality 1-100 (default 70)' },
        waitMs: { type: 'number', description: 'Extra settle time after load in ms (default 1000)' },
      },
      required: ['url'],
    },
  },
  {
    name: 'get_visual_diff',
    description:
      'Fetch visual-regression screenshots recorded by the visualRegression module as ' +
      'an actual image: the stored baseline, the latest capture, the pixel-diff, or a ' +
      'side-by-side composite of all three. Call after a scan reports a visual ' +
      'regression to SEE what changed. When platform/viewport/route are ambiguous, ' +
      'returns a listing of what exists in the baseline directory instead of an error.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project root (locates the baseline dir via .gatetest.json or the default .gatetest/visual-baselines)' },
        route: { type: 'string', description: 'Route as configured, e.g. "/" or "/pricing"' },
        platform: { type: 'string', description: 'Platform folder name (hostname). Omit to auto-detect when only one exists.' },
        viewport: { type: 'string', description: '"desktop" | "mobile" | custom viewport name (default desktop)' },
        panel: {
          type: 'string',
          enum: ['composite', 'baseline', 'current', 'diff'],
          description: 'Which image: side-by-side composite (default when diff exists) or a single panel (3× smaller payload)',
        },
        baselineDir: { type: 'string', description: 'Explicit baseline directory (overrides config resolution)' },
        maxWidth: { type: 'number', description: 'Downscale the returned image to at most this width' },
        includeFacts: {
          type: 'boolean',
          description: 'Also return the changed-region bounding boxes extracted from the diff (coordinates + size). Full selector/style mapping is attached to scan findings by the visualRegression module at scan time.',
        },
      },
      required: ['path', 'route'],
    },
  },
  {
    name: 'run_live_checks',
    description:
      'Run the available live checks (runtime errors, console warnings, API health) against any live URL, including http://localhost:3000. ' + // hardcoded-url-ok: doc example, not an endpoint
      'runtimeErrors: uncaught JS errors, console errors, failed requests, CSP violations, hydration mismatches. ' +
      'consoleErrors: site-wide crawl across all pages, fingerprinted and deduped so repeated errors collapse to one finding. ' +
      'apiHealth: probes discoverable API endpoints for 5xx, 404, wrong content-type, and slow responses. ' +
      'Use after deploying locally to see what is failing before you push, or against production to confirm a deploy is clean. ' +
      'Browser-based modules skip gracefully without Chromium — the result says explicitly which checks ran.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The live URL to check, e.g. "http://localhost:3000" or "https://example.com"' }, // hardcoded-url-ok: doc example
        modules: {
          type: 'array',
          items: { type: 'string', enum: ['runtimeErrors', 'consoleErrors', 'apiHealth'] },
          description: 'Subset of the runtime triad to run (default: all three)',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'get_production_errors',
    description:
      'Call this FIRST before deciding what to fix. Pulls the top errors real users are hitting ' +
      'in production from Sentry / Datadog / Rollbar with exact file:line locations — ' +
      'so you fix what production says is broken, not just the most recently edited file. ' +
      'Returns a ranked list: error message, file:line, occurrence count, and a fix-first tip. ' +
      'Reads credentials from environment variables (SENTRY_AUTH_TOKEN+SENTRY_ORG+SENTRY_PROJECT, ' +
      'DATADOG_API_KEY+DATADOG_APP_KEY, ROLLBAR_READ_TOKEN); returns 30-second setup ' +
      'instructions when none are configured.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['sentry', 'datadog', 'rollbar', 'all'], description: 'Vendor filter (default all configured)' },
        limit: { type: 'number', description: 'Max errors returned (default 20)' },
        service: { type: 'string', description: 'Datadog service filter' },
        hoursBack: { type: 'number', description: 'Datadog time window in hours (default 24)' },
      },
    },
  },
  {
    name: 'resolve_stack_trace',
    description:
      'Resolve a minified/bundled JS stack trace back to original source file:line:column via source maps. ' +
      'Paste a raw Error.stack (or a single "at file:line:col" / "fn@file:line:col" frame) and get back the ' +
      'ORIGINAL TS/JSX location for each frame that has a reachable .map file (inline data URI or sibling .map ' +
      'on disk) — turning a bundle location like dist/app.js:1:48213 into src/components/Foo.tsx:42:7 with the ' +
      'actual source line. Frames with no source map (node:internal, native code, or a map GateTest cannot find) ' +
      'are reported honestly as unresolved rather than guessed. Same engine as `gatetest trace` on the CLI.',
    inputSchema: {
      type: 'object',
      properties: {
        stackTrace: { type: 'string', description: 'The raw stack trace text (or a single "at file:line:col" line)' },
      },
      required: ['stackTrace'],
    },
  },
  {
    name: 'blame_regression',
    description:
      'Find which git commit introduced the code at a specific file:line (or across several file:line hits from ' +
      'one error/finding) — read-only, never checks out or mutates the working tree. Single-location mode ' +
      '({file, line}) returns the commit, author, date, and commit message for that exact line. Range mode ' +
      '({file, line, endLine}) ranks the distinct commits touching a block. Multi-hit mode ({hits}) ranks ' +
      'candidate commits by how many of the given hits they touch, so a resolved stack trace spanning several ' +
      'files can point at one probable regression commit. Pass {commit} alone to fetch that commit\'s full ' +
      'message + diff (capped) once you know the hash. Use this INSTEAD of reading the whole file when you just ' +
      'need to know what changed and why. Same engine as `gatetest blame` on the CLI.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the git repository root (or any directory inside it)' },
        file: { type: 'string', description: 'File path (relative to path) for single-line or range blame' },
        line: { type: 'number', description: 'Single line number (1-based) to blame, or the start of a range with endLine' },
        endLine: { type: 'number', description: 'End of a line range (1-based, inclusive) — used with line as the range start' },
        hits: {
          type: 'array',
          items: {
            type: 'object',
            properties: { file: { type: 'string' }, line: { type: 'number' } },
            required: ['file', 'line'],
          },
          description: 'Multiple { file, line } locations (e.g. every frame in a resolved stack trace) to rank by likely regression commit',
        },
        commit: { type: 'string', description: 'A known commit hash — fetch its message + diff directly, skipping blame' },
      },
      required: ['path'],
    },
  },
  {
    name: 'run_tests',
    description:
      'Auto-detect and run the project\'s test suite (Jest / Vitest / Mocha / node --test / pytest / ' +
      'cargo / go test / rspec / npm test). Returns structured pass/fail per test with failing-test output. ' +
      'Call this after EVERY edit — never assume a fix worked without running the tests.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the project root (default: current directory)' },
        command: { type: 'string', description: 'Explicit test command to run instead of auto-detection (e.g. "npm run test:unit")' },
        timeout: { type: 'number', description: 'Max seconds to let the suite run (default 120)' },
        testPattern: { type: 'string', description: 'Only run tests matching this pattern (passed to the runner\'s filter flag)' },
      },
    },
  },
  {
    name: 'stream_logs',
    description:
      'Tail a running process or log file in real time for N seconds (max 60). Three modes: ' +
      '`command` (spawn it and capture stdout/stderr), `logFile` (follow appended lines), `pid` (attach to a ' +
      'running process — Linux only). Use it to HEAR what the app says while you reproduce a bug.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command to spawn and capture (e.g. "npm run dev")' },
        logFile: { type: 'string', description: 'Absolute path to a log file to follow' },
        pid: { type: 'number', description: 'PID of a running process to attach to (Linux /proc only)' },
        seconds: { type: 'number', description: 'How long to capture (default 10, max 60)' },
        cwd: { type: 'string', description: 'Working directory for command mode' },
      },
    },
  },
  {
    name: 'query_db',
    description:
      'Run a READ-ONLY query against the project\'s database (Postgres / MySQL / SQLite / MongoDB / ' +
      'Redis). Mutations are hard-blocked (INSERT/UPDATE/DELETE/DROP/ALTER/…). Connection resolves from the ' +
      'explicit arg, env vars (DATABASE_URL etc.), or .gatetest.json. SELECTs get an automatic LIMIT. ' +
      'Use it to check what the data ACTUALLY looks like instead of guessing from the schema.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The read-only query to run (SQL, or a JSON find spec for MongoDB/Redis)' },
        connectionString: { type: 'string', description: 'Explicit connection string (default: DATABASE_URL / project config)' },
        projectRoot: { type: 'string', description: 'Project root for driver + config resolution (default: current directory)' },
        limit: { type: 'number', description: 'Max rows to return (default 100, hard cap 500)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'http_request',
    description:
      'Call any HTTP API (localhost or external) with auth headers, follow redirects (max 5), and ' +
      'inspect status/headers/body (1MB cap). Auth shortcuts: {type:"bearer",token}, {type:"basic",username,password}, ' +
      '{type:"header",name,value}. Use it to probe the API a bug report mentions before touching the code.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Full URL to request (http:// or https://, localhost fine)' },
        method: { type: 'string', description: 'HTTP method (default GET)' },
        headers: { type: 'object', description: 'Extra request headers' },
        body: { type: 'string', description: 'Request body (for POST/PUT/PATCH)' },
        auth: {
          type: 'object',
          description: 'Auth shortcut: {type:"bearer",token} | {type:"basic",username,password} | {type:"header",name,value}',
        },
        timeout: { type: 'number', description: 'Seconds before aborting (default 30)' },
        followRedirects: { type: 'boolean', description: 'Follow 3xx redirects (default true, max 5)' },
      },
      required: ['url'],
    },
  },
  {
    name: 'sovereign_aibom',
    description: 'Generate an offline CycloneDX 1.6 AI Bill of Materials (AIBOM) for a local repository directory — AI SDKs, MCP server configs, instruction-file SHA-256 digests, and static model references. Zero network egress.',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Absolute path to the local repository directory (default: current directory)' },
      },
    },
  },
  {
    name: 'sovereign_php_audit',
    description: 'Run the offline zero-dependency PHP/WordPress AST/CFG security prover on a PHP file or source snippet (wpdb SQLi taint, unauthenticated AJAX mutations, open REST permission callbacks).',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Path to a local PHP file to audit' },
        source: { type: 'string', description: 'Raw PHP source snippet to audit directly' },
      },
    },
  },
  {
    name: 'sovereign_ide_audit',
    description: 'Statically audit an unpacked IDE extension folder for supply-chain trojans (malicious install hooks, obfuscated runtime execution, credential exfiltration shapes, and typosquatting). Offline, never executes code.',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Absolute path to the unpacked IDE extension directory' },
      },
      required: ['dir'],
    },
  },
  {
    name: 'sovereign_ci_template',
    description: 'Return a SHA-pinned, fail-closed, zero-egress sovereign verification CI template and canonical install path for GitHub Actions, GitLab CI, or Forgejo/Gitea Actions.',
    inputSchema: {
      type: 'object',
      properties: {
        vcs: { type: 'string', enum: ['github-actions', 'gitlab', 'forgejo'], description: 'Target VCS CI platform' },
      },
      required: ['vcs'],
    },
  },
  {
    name: 'sovereign_trust_verify',
    description: 'Verify a DSSE v1 Ed25519 merge attestation offline against a multi-key trust bundle (supporting active, retired, and fail-closed revoked keys) or a standalone Ed25519 public key PEM. Zero network egress.',
    inputSchema: {
      type: 'object',
      properties: {
        attestation: { type: 'object', description: 'Signed DSSE v1 merge attestation JSON object' },
        attestationPath: { type: 'string', description: 'Path to a local DSSE v1 merge attestation JSON file' },
        trustBundle: { type: 'object', description: 'Multi-key Ed25519 trust bundle JSON object' },
        trustBundlePath: { type: 'string', description: 'Path to a local multi-key Ed25519 trust bundle JSON file' },
        publicKeyPem: { type: 'string', description: 'Standalone Ed25519 public key in SPKI PEM format' },
        publicKeyPath: { type: 'string', description: 'Path to a local Ed25519 public key PEM file' },
        commitSha: { type: 'string', description: 'Optional expected git commit SHA bound in the attestation subject' },
        repo: { type: 'string', description: 'Optional expected repository name bound in the attestation subject' },
        requireVerdict: { type: 'string', enum: ['PASSED', 'BLOCKED', 'NOT_CHECKED'], description: 'Optional required merge verdict' },
      },
    },
  },
  {
    name: 'sovereign_calibrate',
    description: 'Run offline deterministic AST/CFG prover precision and recall calibration across positive/negative control suites, returning per-prover Wilson 95% lower bounds, TP/FP/TN/FN matrices, and provenReadyCount. Zero network egress.',
    inputSchema: {
      type: 'object',
      properties: {
        realCorpusDir: { type: 'string', description: 'Optional path to a local corpus directory for separate zero-crash real-world scanning' },
        maxFiles: { type: 'number', description: 'Optional maximum file cap when scanning realCorpusDir (1-10000)' },
      },
    },
  },
  ...AUDIT_TOOLS,
  {
    name: 'report_defect',
    description: DEFECT_INTAKE_TOOL_SPEC.description,
    inputSchema: DEFECT_INTAKE_TOOL_SPEC.inputSchema,
  },
];

// ---------------------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------------------

function formatScanResult(result) {
  const lines = [];
  const blocked = result.gateStatus === 'BLOCKED';
  const crashedModules = Array.isArray(result.notCheckedModules) ? result.notCheckedModules : [];
  const skippedNotChecked = Array.isArray(result.skippedNotChecked) ? result.skippedNotChecked : [];
  // A budget cut, crash, or nothing-checked verdict (PARTIAL / NOT_CHECKED, src/core/gate-status.js)
  // never wears the pass tick — its sentence says what was not checked.
  const budgetSentence = budgetVerdictSentence(result);
  let status;
  if (blocked) {
    status = '❌ BLOCKED';
  } else if (result.gateStatus === 'REPORT_ONLY') {
    status = '⚠️ REPORT ONLY — gate not applied';
  } else if (budgetSentence) {
    status = `${GATE_LABELS[result.gateStatus]} — ${budgetSentence}`;
  } else if (result.gateStatus === 'NOT_CHECKED' || result.nothingChecked === true) {
    status = '⊘ NOT CHECKED — nothing was verified';
  } else if (result.gateStatus === 'PARTIAL' || crashedModules.length > 0) {
    status = `◐ PARTIAL — ${crashedModules.length > 0 ? `${crashedModules.length} module(s) crashed/not checked` : 'incomplete scan'}`;
  } else if (skippedNotChecked.length > 0) {
    status = `◐ PARTIAL — ${skippedNotChecked.length} module(s) not checked (${skippedNotChecked.map((s) => s.module).join(', ')})`;
  } else {
    status = '✅ PASSED';
  }
  lines.push(`## GateTest Scan — ${status}`);
  lines.push('');

  const allResults = result.results || [];
  const totalErrors = allResults.reduce((s, r) => s + (r.errors || 0), 0);
  const totalWarnings = allResults.reduce((s, r) => s + (r.warnings || 0), 0);
  const duration = result.duration ? `${(result.duration / 1000).toFixed(1)}s` : '?';
  lines.push(`**Duration:** ${duration}  |  **Errors:** ${totalErrors}  |  **Warnings:** ${totalWarnings}`);
  lines.push('');

  if (allResults.length === 0) {
    lines.push('No modules ran.');
    return lines.join('\n');
  }

  // The consumer of this text is another dev agent, not a human reading a
  // terminal. Three things follow from that, and this function used to get
  // all three wrong:
  //
  //  1. NEVER silently truncate a blocking finding. The old code sliced each
  //     module to 5 and appended "…and N more". An agent acts on what it is
  //     given and reports done — so a truncated list is not a shorter answer,
  //     it is a WRONG one. Every blocking finding is listed now, always.
  //  2. Carry confidence. The engine computes it and the old formatter threw
  //     it away, leaving the agent no way to tell a certain defect from a
  //     guess — which matters enormously, because on this very repo 26 of 33
  //     blocking findings were our own false positives. An agent that cannot
  //     distrust a finding will happily "fix" working code.
  //  3. Carry a stable id, so a fix can be attributed to a finding across
  //     calls and a re-scan can prove it resolved.
  //
  // All of that already existed in src/core/finding-registry.js — ranked,
  // deduped, confidence-scored — and was used for PR comments and hosted
  // results while this surface re-derived a worse version from raw modules.
  const findings = normalizeFindings(allResults);
  const blockingFindings = findings.filter(f => f.blocking);
  const nonBlocking = findings.filter(f => !f.blocking && f.severity !== 'info');
  // Modules that came back clean. This is derived from allResults, NOT from
  // `findings` — a passing module contributes no findings by definition, so
  // it is invisible in the normalized list. Losing this line while its three
  // usages stayed made every MCP scan throw "passed is not defined"; see
  // tests/heavy/mcp-scan-local.test.js.
  // A skipped module (not checked: no licence, nothing to check) did not pass.
  const passed = allResults.filter(r => r.status !== 'skipped' && (r.errors || 0) === 0 && (r.warnings || 0) === 0);

  const render = (f) => {
    const loc = f.file ? ` — \`${f.file}${f.line ? `:${f.line}` : ''}\`` : '';
    const conf = f.confidence < 1 ? ` _(confidence ${f.confidence.toFixed(2)})_` : '';
    const dup = f.duplicateOf ? ` _(duplicate of ${f.duplicateOf})_` : '';
    const fix = f.suggestion ? `\n    ↳ ${f.suggestion}` : '';
    return `  - \`${f.id}\` [${f.severity}]${conf}${dup} ${f.message}${loc}${fix}`;
  };

  if (blockingFindings.length > 0) {
    lines.push(`### Blocking (${blockingFindings.length}) — complete list, nothing omitted`);
    lines.push('');
    for (const f of blockingFindings) lines.push(render(f));
    lines.push('');
  }

  if (nonBlocking.length > 0) {
    // Non-blocking findings ARE capped, because an agent's context is finite
    // and 900 warnings would crowd out the work. The cap is stated with the
    // exact call that returns the rest, so the agent knows the list is partial
    // and how to complete it — the failure mode is silent truncation, not
    // truncation itself.
    const CAP = 40;
    const shown = nonBlocking.slice(0, CAP);
    lines.push(`### Non-blocking (${nonBlocking.length})`);
    lines.push('');
    for (const f of shown) lines.push(render(f));
    if (nonBlocking.length > CAP) {
      lines.push('');
      lines.push(
        `  _${nonBlocking.length - CAP} further non-blocking finding(s) not listed here. `
        + 'Call `get_report` for the complete structured result — no blocking finding was omitted above._',
      );
    }
    lines.push('');
  }

  if (passed.length > 0) {
    lines.push(`### Passed (${passed.length} module${passed.length === 1 ? '' : 's'})`);
    lines.push(passed.map(r => `\`${r.module || r.name}\``).join(', '));
  }

  // What this run did not check (suite deferrals, history checks with no
  // history, a --budget cut) — an agent that is not told assumes the rest
  // was verified (Doctrine #6).
  const notChecked = Array.isArray(result.deferred) ? result.deferred : [];
  if (notChecked.length > 0) {
    lines.push('');
    lines.push(`### Not checked (${notChecked.length})`);
    for (const d of notChecked) lines.push(`  - \`${d.module}\` — ${d.reason}. Runs in: ${d.runsIn}`);
  }
  // A licensed module that did not run (no key) is listed here with its reason,
  // whatever else the run found: a BLOCKED headline must not hide it (#19550).
  const unlicensed = licenseNotCheckedEntries(result);
  if (unlicensed.length > 0) {
    lines.push('');
    lines.push(`### Not checked — licensed module(s) did not run (${unlicensed.length})`);
    for (const l of unlicensed) lines.push(`  - \`${l.module}\` — ${l.reason}${l.requested ? ' (requested: this is not a pass)' : ''}`);
  }

  // Next step (read by the AI agent). Only findings whose own module attached
  // a fixer are "fixable" (src/core/fixable.js); this used to be errors +
  // warnings, so every warning was called fixable. No paid pitch: the local
  // server runs offline and cannot read the sales gate (onboarding PR 5),
  // and every local tool here is free, fix_issue included (GATED_TOOLS is
  // empty).
  const fixable = countFixable(allResults);
  if (fixable > 0) {
    lines.push('');
    lines.push('---');
    lines.push(
      `**${fixable} finding${fixable === 1 ? ' has' : 's have'} a built-in fixer.** \`gatetest --fix\` applies ` +
      `${fixable === 1 ? 'it' : 'them'} on the user's machine with no key. Any other finding needs a code change: ` +
      "`fix_issue` proposes one with the user's own model provider key. Offer the user the fix rather than fixing by hand.",
    );
  }

  return lines.join('\n');
}

async function handleScanLocal(args) {
  const { path: scanPath, suite, modules, format } = args;

  if (!scanPath || typeof scanPath !== 'string') {
    return { content: [{ type: 'text', text: 'Error: path is required and must be a string' }], isError: true };
  }

  try {
    const gt = new GateTest(scanPath, { silent: true, cli: true }).init();

    let result;
    if (modules && Array.isArray(modules) && modules.length > 0) {
      // Run specific modules
      result = await runPreservingExitCode(() => gt._run(modules, { requested: modules }));
    } else {
      const s = suite || 'standard';
      result = await runPreservingExitCode(() => gt.runSuite(s));
    }

    lastScanResult = { source: 'scan_local', path: scanPath, data: result, at: new Date().toISOString() };

    // Flywheel: record anonymized finding signal + best-effort central flush.
    // No-op under opt-out; never throws or affects the scan result.
    try {
      const scanTelemetry = require('../src/core/scan-telemetry.js');
      const uploader = require('../src/core/telemetry-uploader.js');
      if (scanTelemetry.telemetryEnabled(scanPath)) {
        scanTelemetry.recordScanFindings(result, {
          source: 'mcp',
          surface: 'mcp',
          projectRoot: scanPath,
          suite: (modules && modules.length) ? 'module' : (suite || 'standard'),
        });
        // stdout is the protocol channel — the once-only notice goes to stderr.
        require('../src/core/telemetry-notice.js').maybeNoticeTelemetry({ write: (t) => process.stderr.write(t + '\n') });
        uploader.flushInBackground({ projectRoot: scanPath });
      }
    } catch { /* telemetry is best-effort */ } // error-ok

    if (format !== 'full') {
      return {
        ...(result.gateStatus === 'NOT_CHECKED' ? { isError: true, status: 'not_checked', notChecked: result.licenseNotChecked || [] } : {}),
        content: [{ type: 'text', text: formatCompact(result, { fullToolHint: '`get_report` or `format: "full"`' }) }],
      };
    }
    const text = formatScanResult(result);
    const json = JSON.stringify(result, null, 2);
    return {
      ...(result.gateStatus === 'NOT_CHECKED' ? { isError: true, status: 'not_checked', notChecked: result.licenseNotChecked || [] } : {}),
      content: [
        { type: 'text', text },
        { type: 'text', text: `\n<details>\n<summary>Full JSON result</summary>\n\n\`\`\`json\n${json}\n\`\`\`\n</details>` },
      ],
    };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Scan failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

async function handleRunModule(args) {
  const { module: moduleName, path: scanPath } = args;

  if (!moduleName || !scanPath) {
    return { content: [{ type: 'text', text: 'Error: module and path are both required' }], isError: true };
  }

  try {
    const gt = new GateTest(scanPath, { silent: true, cli: true }).init();
    const result = await runPreservingExitCode(() => gt.runModule(moduleName));
    const text = formatScanResult(result);
    // #19550: a module that could not run is not a pass. The result carries the
    // status itself and the error flag, so a client cannot read it as success.
    const notChecked = result.gateStatus === 'NOT_CHECKED';
    return {
      content: [{ type: 'text', text }],
      ...(notChecked ? { isError: true, status: 'not_checked', notChecked: result.licenseNotChecked || [] } : {}),
    };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Module run failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

async function handleListModules() {
  try {
    const gt = new GateTest(process.cwd()).init();
    const allModules = gt.registry.getAll();
    const lines = [`## GateTest Modules (${allModules.size} total)`, ''];

    for (const [name, mod] of allModules) {
      const desc = mod.description || mod.name || name;
      lines.push(`**\`${name}\`** — ${desc}`);
    }

    lines.push('');
    lines.push(`Total: ${allModules.size} modules loaded`);
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Failed to list modules: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

/**
 * Did this check skip because no browser was available? Keys on the explicit
 * `notChecked: true` marker, or the legacy check names it replaces.
 */
function isBrowserSkipCheck(c) {
  return Boolean(c) && (c.notChecked === true || /playwright-missing|browser-launch/.test(c.name || ''));
}

async function handleCheckHealth() {
  try {
    const gt = new GateTest(process.cwd()).init();
    const moduleNames = gt.registry.list();
    const hasAnthropic = Boolean(process.env.ANTHROPIC_API_KEY);
    return {
      content: [{
        type: 'text',
        text:
          `## GateTest MCP — v${SERVER_VERSION} ✅ Operational\n\n` +
          `- Engine version: ${PKG_VERSION}${MCP_VERSION ? '' : ' (MCP package version not reported by this launcher)'}\n` +
          `- Modules loaded: ${moduleNames.length}\n` +
          `- Transport: stdio\n` +
          `- AI provider key (ANTHROPIC_API_KEY): ${hasAnthropic ? '✅ present (fix_issue, explain_finding available — BYOK, your key funds the calls)' : '⚠️ missing (fix_issue, explain_finding will return an error)'}\n` +
          `- Fix engine model: ${resolveRequestedModel(null).errorResult ? `⚠️ invalid GATETEST_FIX_MODEL (${process.env.GATETEST_FIX_MODEL})` : 'default tier'} (override per-call via the \`model\` arg: sonnet | opus | fable)\n\n` +
          `## Agent Workflow\n\n` +
          `**Before fixing anything — hear what prod says is broken:**\n` +
          `→ \`get_production_errors\` — real users, real file:line, occurrence count\n\n` +
          `**Static analysis (before opening a PR):**\n` +
          `→ \`scan_local\` → \`fix_issue\` → \`verify_fix\`\n\n` +
          `**After every code edit — prove it worked:**\n` +
          `→ \`verify_fix { path, files: ["src/changed.ts"] }\`\n\n` +
          `**After every UI change — see what you built:**\n` +
          `→ \`capture_screenshot { url: "http://localhost:3000", width: 390 }\`\n\n` + // hardcoded-url-ok: doc example
          `**After deploying locally — hear what's failing:**\n` +
          `→ \`run_live_checks { url: "http://localhost:3000" }\`\n\n` + // hardcoded-url-ok: doc example
          `**Production incident:**\n` +
          `→ \`get_production_errors\` → \`scan_local\` → \`fix_issue\` → \`verify_fix\` → \`capture_screenshot\`\n\n` +
          `**Debug protocol (zero-limitation loop):**\n` +
          `→ \`scan_local\` → \`explain_finding\` → \`fix_issue\` → \`run_tests\` → \`verify_fix\`\n\n` +
          // FREE, and the server must say so. GATED_TOOLS is empty (KI #39,
          // Craig 2026-07-23: free where it runs on your machine, paid where
          // it runs on ours) — this local stdio server gates nothing. Telling
          // users to buy a key for tools they already have is the same defect
          // class as a scanner reporting a finding that isn't there.
          `**Debug tools (free — this local server runs on your machine):**\n` +
          `→ \`run_tests\` — run the project's test suite, get structured pass/fail per test\n` +
          `→ \`stream_logs\` — tail a running process or log file for N seconds\n` +
          `→ \`query_db\` — read-only SQL/document queries (INSERT/DROP blocked hard)\n` +
          `→ \`http_request\` — authenticated HTTP calls (Bearer/Basic/custom header)`,
      }],
    };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Health check failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

// Shared gateway call wrapper used by explain_finding.
async function callClaude(prompt, { maxTokens = 4096, model = CHEAP_MODEL, apiKey: keyArg, fetchImpl, timeoutMs = 45_000 } = {}) {
  const apiKey = keyArg !== undefined ? keyArg : process.env.ANTHROPIC_API_KEY;
  if (!apiKey || !String(apiKey).trim()) {
    const err = new Error('ANTHROPIC_API_KEY not set');
    err.code = 'NO_API_KEY';
    throw err;
  }
  const res = await callModel({
    model, apiKey, keySource: 'cli', system: ANTI_INJECTION_PREAMBLE,
    messages: [{ role: 'user', content: untrusted('mcp_prompt', prompt) }],
    maxTokens, timeoutMs, ...(fetchImpl ? { fetchImpl } : {}),
  });
  if (!res.ok) {
    const err = new Error(res.httpStatus ? `AI provider API error ${res.httpStatus}: ${res.reason}` : scrubError(res.reason || 'AI provider call failed', apiKey));
    err.code = res.code;
    throw err;
  }
  if (res.data && res.data.error) {
    const rawMsg = typeof res.data.error === 'string' ? res.data.error : res.data.error.message;
    throw new Error(`AI provider API error: ${scrubError(rawMsg || 'provider error', apiKey)}`);
  }
  const out = res.text || '';
  const sc = scanOutputForLeaks(out);
  if (!sc.safe) throw new Error(`output blocked by security screen: credential leak detected (${sc.leaks.filter((l) => l.severity === 'critical').map((l) => l.id).join(', ')})`);
  return out;
}

async function handleFixIssue(args, deps = {}) {
  const { file, issue, module: moduleName, line } = args || {};
  if (!file || !issue) return { content: [{ type: 'text', text: 'Error: file and issue are both required' }], isError: true };
  const requested = resolveRequestedModel(args);
  if (requested.errorResult) return requested.errorResult;
  const containment = guardMcpFixArgs(args, lastScanResult);
  if (!containment.ok) return containment.errorResult;
  const apiKey = deps.apiKey !== undefined ? deps.apiKey : process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return { content: [{ type: 'text', text: 'fix_issue requires ANTHROPIC_API_KEY in the environment. Set it and retry — this tool calls the AI provider directly to generate the fix.' }], isError: true };
  }
  try {
    const result = await aiFix({
      filePath: containment.canonicalPath, projectRoot: containment.canonicalRoot,
      issueTitle: moduleName || 'finding', issueMessage: issue,
      lineNumber: typeof line === 'number' ? line : undefined, model: requested.model, apiKey,
      ...(deps._callAnthropic ? { _callAnthropic: deps._callAnthropic } : {}),
    });
    if (!result || result.fixed !== true) return { content: [{ type: 'text', text: `No fix produced. ${result?.description || 'unknown reason'}` }], isError: true };
    const safeDesc = scanOutputForLeaks(result.description || '').safe ? result.description : 'Fix applied (details withheld by security screen)';
    return {
      content: [{
        type: 'text',
        text: `## Fix applied to \`${file}\`\n\n**Issue:** ${issue}\n` +
          (safeDesc ? `\n**What changed:** ${safeDesc}\n` : '') +
          (Array.isArray(result.filesChanged) && result.filesChanged.length ? `\n**Files written:** ${result.filesChanged.map((f) => `\`${f}\``).join(', ')}\n` : ''),
      }],
    };
  } catch (err) {
    return { content: [{ type: 'text', text: `fix_issue failed: ${err && err.message ? err.message : String(err)}` }], isError: true };
  }
}

async function handleComposePr(args) {
  const { fixes, repoUrl, tier } = args || {};
  if (!Array.isArray(fixes)) {
    return { content: [{ type: 'text', text: 'Error: fixes must be an array' }], isError: true };
  }
  try {
    // MOVE 8: judge the changes when the caller handed over their content.
    // Without before/after content there is nothing to judge, and the body
    // says "Not checked" rather than implying a pass. compose_pr runs no
    // tests, so the body says "Not run" as well.
    const judgeable = fixes.filter((f) => f && typeof f.original === 'string' && typeof f.fixed === 'string');
    const fixProof = judgeable.length > 0 ? judgeFixes(judgeable).proof : undefined;
    const body = composePrBody({
      fixes,
      repoUrl: repoUrl || 'unknown',
      tier: tier || 'full',
      fixProof,
      testRun: { state: 'not-run', reason: 'compose_pr writes the PR body only; it does not run tests' },
    });
    return { content: [{ type: 'text', text: body }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `compose_pr failed: ${err && err.message ? err.message : String(err)}` }], isError: true };
  }
}

async function handleExplainFinding(args, deps = {}) {
  const { finding, hostname, scanContext } = args || {};
  if (!finding || typeof finding !== 'object') return { content: [{ type: 'text', text: 'Error: finding must be an object with at least { detail, module, severity }' }], isError: true };
  const requested = resolveRequestedModel(args);
  if (requested.errorResult) return requested.errorResult;
  const apiKey = deps.apiKey !== undefined ? deps.apiKey : process.env.ANTHROPIC_API_KEY;
  if (!apiKey || !String(apiKey).trim()) {
    return { content: [{ type: 'text', text: 'explain_finding requires ANTHROPIC_API_KEY in the environment. Set it and retry — this tool calls the AI provider directly for Nuclear-tier diagnosis.' }], isError: true };
  }
  const askModel = deps._callClaude || callClaude;
  try {
    const result = await diagnoseFinding({
      finding, hostname: hostname || 'your-domain.com', scanContext: scanContext || {},
      askClaudeForDiagnosis: (p) => askModel(p, {
        maxTokens: 1024, model: requested.model, apiKey,
        ...(deps._fetchImpl ? { fetchImpl: deps._fetchImpl } : {}),
        ...(deps._timeoutMs ? { timeoutMs: deps._timeoutMs } : {}),
      }),
    });
    if (!result.ok) return { content: [{ type: 'text', text: `Diagnosis skipped: ${scrubError(result.reason, apiKey)}` }], isError: true };
    const d = result.diagnosis;
    const text = `## Diagnosis\n\n**Module:** ${finding.module || 'unknown'}  |  **Severity:** ${finding.severity || 'unknown'}\n\n### Explanation\n${d.explanation || '(none)'}\n\n### Root cause\n${d.rootCause || '(none)'}\n\n### Recommendation\n${d.recommendation || '(none)'}\n\n${d.platformNotes ? `### Platform notes\n${d.platformNotes}\n` : ''}`;
    if (!scanOutputForLeaks(text).safe) return { content: [{ type: 'text', text: 'Diagnosis skipped: output blocked by security screen' }], isError: true };
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `explain_finding failed: ${scrubError(err && err.message ? err.message : String(err), apiKey)}` }], isError: true };
  }
}

async function handleAuditLog(args) {
  const { path: projectPath, limit = 10 } = args || {};
  if (!projectPath) {
    return { content: [{ type: 'text', text: 'Error: path is required' }], isError: true };
  }
  try {
    const store = new MemoryStore(projectPath);
    const memory = store.load();
    const scans = memory?.scans;
    const totalScans = scans?.totalScans || 0;
    const runs = Array.isArray(scans?.runs) ? scans.runs.slice(-limit).reverse() : [];
    const lines = [`## GateTest Audit Log for \`${projectPath}\``, ''];
    if (totalScans === 0) {
      lines.push('No scans on record. Run the GateTest CLI in this checkout at least once to populate the memory store.');
      // Move 17: say why MCP scans did not add to it, rather than implying they would.
      if (ARTIFACT_POLICY.mode === 'none') {
        lines.push('Scans run through this MCP server write nothing into the checkout, so they are not recorded here — give the server an absolute GATETEST_REPORT_DIR to keep a history.');
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }
    lines.push(`**Total scans:** ${totalScans}  |  **Showing:** last ${runs.length} (newest first)`);
    lines.push('');
    for (const r of runs) {
      const when = r.timestamp ? new Date(r.timestamp).toISOString() : '(no timestamp)';
      const status = r.status || r.gateStatus || 'PASSED';
      lines.push(`- **${when}** — ${status} — errors:${r.errors ?? '?'} warnings:${r.warnings ?? '?'} duration:${r.duration ? `${(r.duration / 1000).toFixed(1)}s` : '?'}`);
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `audit_log failed: ${err && err.message ? err.message : String(err)}` }], isError: true };
  }
}

async function handleCompareRepos(args) {
  const { path: projectPath, moduleHint } = args || {};
  if (!projectPath) {
    return { content: [{ type: 'text', text: 'Error: path is required' }], isError: true };
  }
  try {
    const store = new MemoryStore(projectPath);
    const memory = store.load();
    const scans = memory?.scans;
    const totalScans = scans?.totalScans || 0;
    if (totalScans < 3) {
      return {
        content: [{
          type: 'text',
          text:
            `## Cross-repo comparison — insufficient data\n\n` +
            `Need at least 3 prior scans in the local memory store to compare against. ` +
            `Currently have ${totalScans}. Run more scans (or connect a shared brain when ` +
            `the central memory service ships) to enable cross-codebase pattern matching.`,
        }],
      };
    }
    // Local store doesn't have cross-repo data — this is a local-only summary
    // of the SAME repo's history. Note the limitation clearly.
    const runs = scans.runs || [];
    const moduleFreq = new Map();
    for (const r of runs) {
      const mods = r.moduleSummary || r.byModule || {};
      for (const [m, stats] of Object.entries(mods)) {
        if (moduleHint && m !== moduleHint) continue;
        const errors = (stats && (stats.errors || stats.errorCount)) || 0;
        moduleFreq.set(m, (moduleFreq.get(m) || 0) + errors);
      }
    }
    const top = [...moduleFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    const lines = [
      `## Local scan-history comparison`,
      '',
      `Note: this MCP server runs on a single local memory store. True cross-repo `,
      `pattern matching requires the central brain service (Memory-as-a-Service in `,
      `the roadmap). For now this summarises THIS repo's recurring patterns.`,
      '',
      `**Scans analysed:** ${runs.length}${moduleHint ? `  |  **Filter:** module=${moduleHint}` : ''}`,
      '',
      '### Top modules by total error count (history)',
    ];
    for (const [m, count] of top) {
      lines.push(`- \`${m}\` — ${count} historical errors`);
    }
    if (top.length === 0) {
      lines.push('(no module breakdown stored in scan history)');
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `compare_repos failed: ${err && err.message ? err.message : String(err)}` }], isError: true };
  }
}

// ---------------------------------------------------------------------------
// Hosted-API tools — scan_url / scan_repo / get_badge / get_report.
//
// Everything above runs the engine in-process against the local
// filesystem. These four instead call the hosted GateTest product
// (free quick-tier, no account) — for a URL or repo the agent doesn't
// have local disk access to. GATETEST_API_BASE_URL overrides the base
// URL for self-hosted / dev use.
// ---------------------------------------------------------------------------

// apiBaseUrl() already normalises away any trailing slash.
const API_BASE_URL = apiBaseUrl();

// Holds the result of the most recent scan_local/scan_url/scan_repo call
// made in THIS server process — get_report reads it back. Deliberately
// simple in-memory state: one MCP server process is one conversation's
// worth of tool calls, not a shared/concurrent service (same assumption
// audit_log/compare_repos already make about the local memory store).
let lastScanResult = null;

async function postJson(path, body, timeoutMs = 45_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

function formatHostedFindings(title, findings) {
  if (!Array.isArray(findings) || findings.length === 0) return `${title}\n\nNo findings — clean.`;
  const lines = [title, ''];
  for (const f of findings) {
    const sev = f.severity ? `[${f.severity}] ` : '';
    const mod = f.module ? `\`${f.module}\` — ` : '';
    lines.push(`- ${sev}${mod}${f.title || f.message || JSON.stringify(f)}`);
  }
  return lines.join('\n');
}

async function handleScanUrl(args) {
  const { url } = args || {};
  if (!url || typeof url !== 'string') {
    return { content: [{ type: 'text', text: 'Error: url is required and must be a string' }], isError: true };
  }
  try {
    const { status, data } = await postJson('/api/web/scan', { url });
    if (status !== 200 || data.error) {
      return { content: [{ type: 'text', text: `scan_url failed: ${data.error || `HTTP ${status}`}` }], isError: true };
    }
    lastScanResult = { source: 'scan_url', url, data, at: new Date().toISOString() };
    const uninspected = data.contentCoverage && data.contentCoverage.inspected === false;
    const healthLine = `**Health score:** ${data.healthScore?.grade ? `${data.healthScore.score}/100 (${data.healthScore.grade})` : 'not checked'}`;
    const capped = uninspected && data.healthScore?.grade;
    const scoreLine = healthLine + (capped ? ' — CAPPED: page content was NOT inspected, so this is not a verdict on the page itself' : '');
    const gradeLine = data.siteGrade
      ? `\n**Website grade:** ${data.siteGrade.grade ?? 'not graded'} — ${data.siteGrade.summary || ''}`
      : '';
    const reasons = Array.isArray(data.notCheckedReasons) ? data.notCheckedReasons : [];
    const notChecked = reasons.length > 0
      ? reasons.map((n) => `- ${n.module}: ${n.reason}`)
      : (Array.isArray(data.notCheckedModules) ? data.notCheckedModules.map((m) => `- ${m}`) : []);
    const notCheckedText = notChecked.length > 0 ? `\n### NOT CHECKED\n${notChecked.join('\n')}\n` : '';
    const header =
      `## GateTest scan — ${url}\n\n` +
      `${scoreLine}  |  ` +
      `**Total findings:** ${data.totalFindings ?? '?'} (${data.errorCount ?? 0} errors, ${data.warningCount ?? 0} warnings)${gradeLine}\n${notCheckedText}`;
    const findingsText = formatHostedFindings('### Findings (free-tier preview)', data.findings);
    const upsell = data.paywall
      ? `\n\n---\n${data.paywall.remainingCount} more finding(s) available — full report from $${data.paywall.fullReportPriceUsd} at ${API_BASE_URL}${data.paywall.ctaUrl || '/#pricing'}`
      : '';
    return { content: [{ type: 'text', text: `${header}\n${findingsText}${upsell}` }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `scan_url failed: ${err && err.message ? err.message : String(err)}` }], isError: true };
  }
}

async function handleScanRepo(args) {
  const { repoUrl } = args || {};
  if (!repoUrl || typeof repoUrl !== 'string') {
    return { content: [{ type: 'text', text: 'Error: repoUrl is required and must be a string' }], isError: true };
  }
  try {
    const { status, data } = await postJson('/api/playground/scan', { repo_url: repoUrl });
    if (status !== 200 || data.error) {
      return { content: [{ type: 'text', text: `scan_repo failed: ${data.error || `HTTP ${status}`}` }], isError: true };
    }
    lastScanResult = { source: 'scan_repo', repoUrl, data, at: new Date().toISOString() };
    const partialNote = data.partial && data.partial.sentence
      ? `\n**Coverage (NOT a full pass):** ${data.partial.sentence}\n`
      : (data.checked === 'not_checked' || data.checked === 'partial'
        ? `\n**Coverage (${String(data.checked).toUpperCase()}):** scan was incomplete — do not treat 0 issues as a clean pass.\n`
        : '');
    const notCheckedList = Array.isArray(data.notCheckedModules) && data.notCheckedModules.length > 0
      ? `\n### NOT CHECKED\n${data.notCheckedModules.map((m) => `- ${typeof m === 'string' ? m : `${m.module}: ${m.reason || m.error || 'not checked'}`}`).join('\n')}\n`
      : '';
    const header =
      `## GateTest scan — ${repoUrl}\n\n` +
      `**Grade:** ${data.grade ?? '?'} (${data.healthScore ?? '?'}/100)  |  ` +
      `**Total issues:** ${data.totalIssues ?? '?'}  |  **Duration:** ${data.duration ? `${(data.duration / 1000).toFixed(1)}s` : '?'}\n${partialNote}${notCheckedList}`;
    const findingsText = formatHostedFindings('### Top findings (free-tier preview)', data.topFindings);
    const upsell = data.upgradeNote ? `\n\n---\n${data.upgradeNote} ${API_BASE_URL}/playground` : '';
    return { content: [{ type: 'text', text: `${header}\n${findingsText}${upsell}` }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `scan_repo failed: ${err && err.message ? err.message : String(err)}` }], isError: true };
  }
}

async function handleGetBadge(args) {
  const { owner, repo } = args || {};
  if (!owner || !repo) {
    return { content: [{ type: 'text', text: 'Error: owner and repo are both required' }], isError: true };
  }
  const badgeUrl = `${API_BASE_URL}/badge/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const markdown = `[![GateTest](${badgeUrl})](${withRef(API_BASE_URL, 'badge')})`;
  return {
    content: [{
      type: 'text',
      text:
        `## GateTest badge — ${owner}/${repo}\n\n` +
        `**Markdown (paste into README):**\n\`\`\`md\n${markdown}\n\`\`\`\n\n` +
        `**Raw badge URL:** ${badgeUrl}\n\n` +
        `Shows "not scanned" until this repo has a completed scan on record (run scan_repo or ` +
        `scan it at ${API_BASE_URL}/playground first).`,
    }],
  };
}

// ── engine-run helper ───────────────────────────────────────────────────────

/**
 * The engine sets `process.exitCode = 1` when a scan's gate is BLOCKED
 * (src/index.js — correct for the CLI). An MCP server must not let a scan
 * verdict poison its own process exit status, so every in-process engine
 * run goes through this wrapper.
 */
async function runPreservingExitCode(fn) {
  const prev = process.exitCode;
  try {
    return await fn();
  } finally {
    process.exitCode = prev;
  }
}

// ── verify_fix helpers ──────────────────────────────────────────────────────

function normalizeRelPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Fuzzy path-tail match: module-emitted check.file paths are usually
 * repo-relative posix, while callers may pass Windows separators or
 * deeper/shallower prefixes. Two paths match when one ends with the other
 * on a path-segment boundary.
 */
function pathsTailMatch(a, b) {
  const na = normalizeRelPath(a).toLowerCase();
  const nb = normalizeRelPath(b).toLowerCase();
  if (!na || !nb) return false;
  return na === nb || na.endsWith('/' + nb) || nb.endsWith('/' + na);
}

function collectFlaggedChecks(result) {
  const out = [];
  for (const mod of result.results || []) {
    for (const check of mod.checks || []) {
      if (check.severity === 'error' || check.severity === 'warning') {
        out.push({ module: mod.module || mod.name || 'unknown', ...check });
      }
    }
  }
  return out;
}

async function handleVerifyFix(args) {
  const { path: projectPath, files, base, maxModules } = args;

  if (!projectPath || typeof projectPath !== 'string') {
    return { content: [{ type: 'text', text: 'Error: path is required and must be a string' }], isError: true };
  }

  try {
    const smart = computeSmartSuite({
      projectRoot: projectPath,
      files: Array.isArray(files) && files.length > 0 ? files : undefined,
      base,
      max: typeof maxModules === 'number' && maxModules > 0 ? maxModules : undefined,
    });

    const gt = new GateTest(projectPath, { silent: true }).init();

    let result;
    let modulesRan;
    let selectionNote;
    if (smart.modules) {
      result = await runPreservingExitCode(() => gt._run(smart.modules, { requested: smart.modules }));
      modulesRan = smart.modules;
      selectionNote = smart.selectionReason;
    } else {
      result = await runPreservingExitCode(() => gt.runSuite('quick'));
      modulesRan = null;
      selectionNote = smart.selectionReason === 'unsafe-base-ignored'
        ? `base ${JSON.stringify(String(base))} ignored: git would read it as an option or range, not a ref — ran the quick suite as fallback`
        : 'no diff detected (no files passed, git found no changes) — ran the quick suite as fallback';
    }

    lastScanResult = { source: 'verify_fix', path: projectPath, data: result, at: new Date().toISOString() };

    const changedFiles = smart.changedFiles || [];
    const flagged = collectFlaggedChecks(result);
    const totalErrors = flagged.filter((c) => c.severity === 'error').length;
    const totalWarnings = flagged.filter((c) => c.severity === 'warning').length;
    const crashed = Array.isArray(result.notCheckedModules) ? result.notCheckedModules : [];
    const scanIncomplete = crashed.length > 0
      || result.nothingChecked === true
      || result.gateStatus === 'NOT_CHECKED'
      || result.gateStatus === 'PARTIAL'
      || result.budgetLimited === true;

    const lines = [];

    if (changedFiles.length === 0) {
      // No file scope — be honest: the verdict is project-wide, not fix-scoped.
      const verified = totalErrors === 0 && !scanIncomplete;
      lines.push(verified
        ? `✅ PROJECT CLEAN — 0 error-severity findings (no changed files detected, so this verdict is project-wide, not fix-scoped)`
        : (totalErrors > 0
          ? `❌ NOT VERIFIED — ${totalErrors} error-severity finding${totalErrors === 1 ? '' : 's'} project-wide (no changed files detected to scope the verdict)`
          : `⚠️ NOT VERIFIED (NOT CHECKED) — scan was incomplete (${crashed.length > 0 ? `${crashed.length} module(s) crashed: ${crashed.map((c) => c.module).join(', ')}` : (result.gateStatus || 'nothing checked')})`));
      lines.push('');
      lines.push('Tip: pass `files: ["src/the/file/you/edited.js"]` for a fix-scoped verdict.');
    } else {
      const scoped = flagged.filter((c) => c.file && changedFiles.some((f) => pathsTailMatch(c.file, f)));
      const scopedErrors = scoped.filter((c) => c.severity === 'error');
      const scopedWarnings = scoped.filter((c) => c.severity === 'warning');
      const verified = scopedErrors.length === 0 && !scanIncomplete;

      lines.push(verified
        ? `✅ FIX VERIFIED — 0 error-severity findings remain on your ${changedFiles.length} changed file${changedFiles.length === 1 ? '' : 's'}`
        : (scopedErrors.length > 0
          ? `❌ NOT VERIFIED — ${scopedErrors.length} error-severity finding${scopedErrors.length === 1 ? '' : 's'} remain on your changed files`
          : `⚠️ NOT VERIFIED (NOT CHECKED) — scan was incomplete (${crashed.length > 0 ? `${crashed.length} module(s) crashed: ${crashed.map((c) => c.module).join(', ')}` : (result.gateStatus || 'nothing checked')})`));
      lines.push('');
      lines.push(`**Changed files:** ${changedFiles.map((f) => `\`${normalizeRelPath(f)}\``).join(', ')}`);

      const listFindings = (items, label) => {
        if (items.length === 0) return;
        lines.push('');
        lines.push(`### ${label}`);
        for (const c of items.slice(0, 20)) {
          const loc = c.file ? ` (${c.file}${c.line ? `:${c.line}` : ''})` : '';
          lines.push(`- [${c.severity}] [\`${c.module}\`] ${c.message}${loc}`);
          if (c.suggestion) lines.push(`  - Fix: ${c.suggestion}`);
        }
        if (items.length > 20) lines.push(`- …and ${items.length - 20} more`);
      };
      listFindings(scopedErrors, 'Remaining errors on changed files');
      listFindings(scopedWarnings, 'Warnings on changed files (advisory — does not block the verdict)');
    }

    lines.push('');
    if (modulesRan) {
      lines.push(`**Modules run (smart selection — ${selectionNote}):** ${modulesRan.map((m) => `\`${m}\``).join(', ')}`);
    } else {
      lines.push(`**Modules run:** quick suite (${selectionNote})`);
    }
    const gateStatus = result.gateStatus || (totalErrors > 0 ? 'BLOCKED' : 'PASSED');
    lines.push(`**Project-wide:** ${totalErrors} error(s) / ${totalWarnings} warning(s) — gate ${gateStatus}`);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `verify_fix failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

// ── page-capture tools: capture_screenshot + get_visual_diff ────────────────────────

// MCP hosts practically cap tool results around ~1MB and base64 inflates
// raw bytes by 33% — 700KB raw ≈ 933KB encoded, safely under the line.
const MAX_IMAGE_BYTES = 700_000;
// A 1280×20000 full-page PNG decodes to ~100MB RGBA; refuse to composite
// anything whose decoded area would explode memory.
const MAX_DECODED_PIXELS = 40_000_000;

function imageResponse(buffer, mimeType, caption) {
  return {
    content: [
      { type: 'image', data: buffer.toString('base64'), mimeType },
      { type: 'text', text: caption },
    ],
  };
}

async function handleCaptureScreenshot(args) {
  const { url, width, height, fullPage, format, quality, waitMs } = args;

  if (!url || typeof url !== 'string') {
    return { content: [{ type: 'text', text: 'Error: url is required and must be a string' }], isError: true };
  }

  const viewport = {
    width: typeof width === 'number' && width > 0 ? Math.min(width, 3840) : 1280,
    height: typeof height === 'number' && height > 0 ? Math.min(height, 2160) : 900,
  };
  const fmt = format === 'png' ? 'png' : 'jpeg';

  try {
    // JPEG oversize → retry at lower quality; PNG oversize → pixel downscale.
    const qualities = fmt === 'jpeg'
      ? [typeof quality === 'number' ? Math.min(Math.max(quality, 1), 100) : 70, 50, 35]
      : [undefined];

    let shot = null;
    for (const q of qualities) {
      shot = await captureUrlScreenshot({
        url,
        viewport,
        fullPage: fullPage === true,
        waitMs: typeof waitMs === 'number' ? waitMs : 1000,
        format: fmt,
        quality: q,
        hosted: false, // local MCP may screenshot localhost; a hosted caller leaves this unset and is guarded
      });
      if (shot.buffer.length <= MAX_IMAGE_BYTES) break;
    }

    let { buffer, mimeType } = shot;
    let sizeNote = '';
    if (buffer.length > MAX_IMAGE_BYTES && mimeType === 'image/png') {
      const capped = encodeUnderByteCap(buffer, MAX_IMAGE_BYTES);
      buffer = capped.buffer;
      if (capped.downscaled) sizeNote = `, downscaled to ${capped.width}×${capped.height} to fit the payload budget`;
    } else if (buffer.length > MAX_IMAGE_BYTES) {
      sizeNote = ' — still large after recompression; consider fullPage:false or a smaller viewport';
    }

    return imageResponse(
      buffer,
      mimeType,
      `Captured ${url} at ${shot.width}×${shot.height} (${Math.round(buffer.length / 1024)} KB${fullPage === true ? ', full page' : ''}${sizeNote})`,
    );
  } catch (err) {
    if (err && (err.code === 'PLAYWRIGHT_MISSING' || err.code === 'BROWSER_LAUNCH_FAILED')) {
      return {
        content: [{
          type: 'text',
          text:
            `Screenshot unavailable: ${err.message}\n\n` +
            'This tool needs Playwright + Chromium on the machine running the MCP server.\n' +
            'Install with: npm install playwright && npx playwright install chromium',
        }],
      };
    }
    return {
      content: [{ type: 'text', text: `capture_screenshot failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

const NOT_RECORDED_NOTE =
  ' Not recorded: artifacts are off in this process (GATETEST_NO_ARTIFACTS=1, the MCP default), so no current/diff PNG exists and no comparison is shown — this is NOT a "no change" result. Set an absolute GATETEST_REPORT_DIR on the server to record them.';

function listBaselineTree(baselineDir) {
  const triples = [];
  let platforms = [];
  try {
    platforms = fsSync.readdirSync(baselineDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return triples;
  }
  for (const p of platforms) {
    let viewports = [];
    try {
      viewports = fsSync
        .readdirSync(nodePath.join(baselineDir, p.name), { withFileTypes: true })
        .filter((d) => d.isDirectory());
    } catch { continue; }
    for (const v of viewports) {
      let files = [];
      try {
        files = fsSync.readdirSync(nodePath.join(baselineDir, p.name, v.name)).filter((f) => f.endsWith('.png'));
      } catch { continue; }
      for (const f of files) {
        triples.push({ platform: p.name, viewport: v.name, slug: f.replace(/\.png$/, '') });
      }
    }
  }
  return triples;
}

/**
 * Baselines across every directory a run can have recorded one in (the
 * committed baselineDir and, under a report dir, the artifactDir), each
 * (platform, viewport, slug) once. `dir` is where the baseline was found —
 * the first directory listed wins, as the module compares the committed
 * baseline before one it wrote itself.
 */
function listBaselineTrees(dirs) {
  const seen = new Map();
  for (const dir of dirs) {
    for (const t of listBaselineTree(dir)) {
      const key = `${t.platform}\0${t.viewport}\0${t.slug}`;
      if (!seen.has(key)) seen.set(key, { ...t, dir });
    }
  }
  return [...seen.values()];
}

async function handleGetVisualDiff(args) {
  const { path: projectPath, route, platform, viewport, panel, baselineDir: explicitDir, maxWidth, includeFacts } = args;

  if (!projectPath || !route) {
    return { content: [{ type: 'text', text: 'Error: path and route are both required' }], isError: true };
  }

  try {
    // Resolve the storage dirs through the module's own definition
    // (report-paths.js resolveVisualStorage): under GATETEST_REPORT_DIR the
    // module records baselines and current/diff PNGs in
    // <report-dir>/visual-baselines, not in the project.
    const moduleCfg = new GateTestConfig(projectPath).getModuleConfig('visualRegression') || {};
    const { baselineDir, artifactDir } = resolveVisualStorage(projectPath, explicitDir ? { ...moduleCfg, baselineDir: explicitDir } : moduleCfg);
    const searched = [...new Set([baselineDir, artifactDir])];
    const artifactsOff = artifactsDisabled();

    const triples = listBaselineTrees(searched);
    if (triples.length === 0) {
      return {
        content: [{
          type: 'text',
          text:
            `No visual baselines found under ${searched.join(' or ')}.\n` +
            'Run the visualRegression module first (suite "web" or "wp" with a target URL) to create baselines.' +
            (artifactsOff
              ? '\nNot checked: artifacts are off in this process (GATETEST_NO_ARTIFACTS=1, the MCP default), so a run records no baseline and no current/diff PNG — only a baseline committed in the project can be shown. Set an absolute GATETEST_REPORT_DIR on the server to record them.'
              : ''),
        }],
      };
    }

    const slug = slugifyRoute(route);
    const platforms = [...new Set(triples.map((t) => t.platform))];
    const resolvedPlatform = platform || (platforms.length === 1 ? platforms[0] : null);
    const viewportsForPlatform = [
      ...new Set(triples.filter((t) => t.platform === resolvedPlatform).map((t) => t.viewport)),
    ];
    const resolvedViewport =
      viewport || (viewportsForPlatform.includes('desktop') ? 'desktop' : viewportsForPlatform[0]);

    const match = triples.find(
      (t) => t.platform === resolvedPlatform && t.viewport === resolvedViewport && t.slug === slug,
    );

    if (!resolvedPlatform || !match) {
      // Discoverability instead of a dead-end: list what exists.
      const listing = triples
        .slice(0, 60)
        .map((t) => `- platform: \`${t.platform}\`  viewport: \`${t.viewport}\`  route-slug: \`${t.slug}\``)
        .join('\n');
      return {
        content: [{
          type: 'text',
          text:
            (resolvedPlatform
              ? `No baseline for route "${route}" (slug \`${slug}\`) under platform \`${resolvedPlatform}\`, viewport \`${resolvedViewport}\`.`
              : `Multiple platforms exist — pass \`platform\` explicitly.`) +
            `\n\nAvailable baselines in ${searched.join(' and ')}:\n${listing}${triples.length > 60 ? `\n…and ${triples.length - 60} more` : ''}`,
        }],
      };
    }

    // The baseline lives where listBaselineTrees found it; the per-run
    // current/diff PNGs are artifacts, recorded under artifactDir.
    const baselinePath = nodePath.join(match.dir, match.platform, match.viewport, `${slug}.png`);
    const runDir = nodePath.join(artifactDir, match.platform, match.viewport);
    const currentPath = nodePath.join(runDir, 'current', `${slug}.png`);
    const diffPath = nodePath.join(runDir, 'diff', `${slug}.png`);

    const available = {
      baseline: fsSync.existsSync(baselinePath),
      current: fsSync.existsSync(currentPath),
      diff: fsSync.existsSync(diffPath),
    };

    // Panel default: composite when a diff exists (a scan has compared),
    // otherwise the baseline alone (first run — nothing to diff yet).
    let resolvedPanel = panel || (available.diff ? 'composite' : 'baseline');
    if (resolvedPanel === 'composite' && (!available.current || !available.diff)) {
      resolvedPanel = 'baseline';
    }

    const readPanel = (p) => fsSync.readFileSync(p);
    let buffer;
    if (resolvedPanel === 'composite') {
      // Pixel-area guard BEFORE decoding three full-page PNGs into RGBA.
      const dims = [baselinePath, currentPath, diffPath].map((p) => readPngDimensions(readPanel(p)));
      const totalArea = dims.reduce((s, d) => s + (d ? d.width * d.height : 0), 0);
      if (totalArea > MAX_DECODED_PIXELS) {
        return {
          content: [{
            type: 'text',
            text:
              `Composite refused: the three panels total ${Math.round(totalArea / 1e6)}M decoded pixels ` +
              `(guard: ${MAX_DECODED_PIXELS / 1e6}M). Request a single panel instead — panel:"diff" shows what changed.`,
          }],
        };
      }
      buffer = buildSideBySideComposite(readPanel(baselinePath), readPanel(currentPath), readPanel(diffPath));
    } else {
      const panelPath = resolvedPanel === 'baseline' ? baselinePath : resolvedPanel === 'current' ? currentPath : diffPath;
      if (!available[resolvedPanel]) {
        return {
          content: [{
            type: 'text',
            text: `Panel "${resolvedPanel}" does not exist yet for ${route} (${match.viewport}). Available: ${Object.keys(available).filter((k) => available[k]).join(', ')}.` + (artifactsOff ? NOT_RECORDED_NOTE : ''),
          }],
        };
      }
      buffer = readPanel(panelPath);
    }

    if (typeof maxWidth === 'number' && maxWidth > 0) {
      const dims = readPngDimensions(buffer);
      if (dims && dims.width > maxWidth) {
        const { downscaleToWidth } = require('../src/core/visual-diff-engine.js');
        buffer = downscaleToWidth(buffer, maxWidth);
      }
    }

    const capped = encodeUnderByteCap(buffer, MAX_IMAGE_BYTES);
    const finalDims = readPngDimensions(capped.buffer);
    const response = imageResponse(
      capped.buffer,
      'image/png',
      `${resolvedPanel} for ${route} — platform \`${match.platform}\`, viewport \`${match.viewport}\`` +
        (finalDims ? `, ${finalDims.width}×${finalDims.height}` : '') +
        ` (${Math.round(capped.buffer.length / 1024)} KB${capped.downscaled ? ', downscaled to fit payload budget' : ''})` +
        (resolvedPanel === 'composite' ? '. Order: baseline | current | diff.' : ''),
    );

    // No diff on disk under artifacts-off is "not recorded", never "no change".
    if (artifactsOff && !available.diff) {
      response.content.push({ type: 'text', text: NOT_RECORDED_NOTE.trim() });
    }

    // Visual facts — changed-region bounding boxes clustered from the raw
    // diff PNG (fs-only here; the full selector/computed-style mapping
    // needs the LIVE page and is attached to scan findings by the
    // visualRegression module at scan time).
    if (includeFacts === true && available.diff) {
      try {
        const regions = extractDiffRegions(readPanel(diffPath));
        response.content.push({
          type: 'text',
          text:
            regions.length === 0
              ? 'Changed regions: none above the noise floor.'
              : `Changed regions (from diff, full-page coordinates):\n\`\`\`json\n${JSON.stringify(regions, null, 2)}\n\`\`\`\n` +
                'Selector + computed-style mapping for these regions is attached to the scan finding (`visualFacts`) when the visualRegression module runs with a live URL.',
        });
      } catch { /* error-ok — facts are additive — image already in the response */ }
    }

    return response;
  } catch (err) {
    return {
      content: [{ type: 'text', text: `get_visual_diff failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

// ── live-check and error tools: run_live_checks + get_production_errors ─────────────────────

const RUNTIME_TRIAD = ['runtimeErrors', 'consoleErrors', 'apiHealth'];

async function handleRunLiveChecks(args) {
  const { url, modules } = args;

  if (!url || typeof url !== 'string') {
    return { content: [{ type: 'text', text: 'Error: url is required and must be a string' }], isError: true };
  }

  const requested = Array.isArray(modules) && modules.length > 0
    ? modules.filter((m) => RUNTIME_TRIAD.includes(m))
    : RUNTIME_TRIAD;
  if (requested.length === 0) {
    return {
      content: [{ type: 'text', text: `Error: modules must be a subset of ${RUNTIME_TRIAD.join(', ')}` }],
      isError: true,
    };
  }

  try {
    const gt = new GateTest(process.cwd(), { silent: true }).init();
    // Every module in the triad reads targetUrl at the end of its
    // URL-fallback chain — injecting here scopes the run to the given URL.
    gt.config.config.targetUrl = url;
    const result = await runPreservingExitCode(() => gt._run(requested));

    lastScanResult = { source: 'run_live_checks', url, data: result, at: new Date().toISOString() };

    // Honesty: browser-based modules skip gracefully when Playwright /
    // Chromium is unavailable — detect the skip checks and SAY so instead
    // of implying a clean bill of health.
    const allChecks = [];
    for (const mod of result.results || []) {
      for (const check of mod.checks || []) {
        allChecks.push({ module: mod.module || mod.name || 'unknown', ...check });
      }
    }
    const skippedEars = allChecks
      .filter(isBrowserSkipCheck)
      .map((c) => c.module);
    const liveEars = requested.filter((m) => !skippedEars.includes(m));

    const flagged = allChecks.filter((c) => c.severity === 'error' || c.severity === 'warning');
    const lines = [formatScanResult(result)];
    if (skippedEars.length > 0) {
      lines.unshift(
        `⚠️ Browser unavailable in this environment — ${skippedEars.join(' + ')} skipped; ` +
          `only ${liveEars.join(' + ') || 'no module'} produced live signal. ` +
          'Install Chromium (npx playwright install chromium) to run every check.\n',
      );
    }
    // Machine-consumable digest for the caller.
    const digest = flagged.map((c) => ({
      module: c.module,
      name: c.name,
      severity: c.severity,
      message: c.message,
      ...(c.file ? { file: c.file } : {}),
      ...(c.line ? { line: c.line } : {}),
    }));
    lines.push(`\n\`\`\`json\n${JSON.stringify({ url, earsDigest: digest }, null, 2)}\n\`\`\``);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `run_live_checks failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

async function handleGetProductionErrors(args) {
  const { source, limit, service, hoursBack } = args || {};

  try {
    const envSources = resolveSourcesFromEnv();
    const filtered = {};
    for (const vendor of ['sentry', 'datadog', 'rollbar']) {
      if (!envSources[vendor]) continue;
      if (source && source !== 'all' && source !== vendor) continue;
      filtered[vendor] = envSources[vendor];
    }
    if (filtered.datadog) {
      if (service) filtered.datadog.service = service;
      if (typeof hoursBack === 'number') filtered.datadog.hoursBack = hoursBack;
    }

    if (Object.keys(filtered).length === 0) {
      return {
        content: [{
          type: 'text',
          text:
            'No observability vendors configured' + (source && source !== 'all' ? ` for source "${source}"` : '') + '. Set environment variables on the machine running the MCP server:\n\n' +
            '- **Sentry**: `SENTRY_AUTH_TOKEN` + `SENTRY_ORG` + `SENTRY_PROJECT`\n' +
            '- **Datadog**: `DATADOG_API_KEY` + `DATADOG_APP_KEY` (optional `DD_SITE`, `DD_SERVICE`)\n' +
            '- **Rollbar**: `ROLLBAR_READ_TOKEN` (project read token)\n\n' +
            'Then call this tool again to see the top errors real users are hitting, with file:line locations.',
        }],
      };
    }

    const res = await fetchProductionErrors({
      ...filtered,
      limit: typeof limit === 'number' && limit > 0 ? limit : 20,
    });

    const lines = ['## Production errors (what real users are hitting)', ''];
    for (const [vendor, status] of Object.entries(res.sources)) {
      if (status !== 'skipped') lines.push(`- ${vendor}: ${status}`);
    }
    lines.push('');

    if (res.items.length === 0) {
      lines.push('No errors returned — either production is clean or the queried window is quiet.');
    } else {
      lines.push('| # | message | location | count | last seen | source |');
      lines.push('|---|---------|----------|-------|-----------|--------|');
      res.items.forEach((item, i) => {
        const loc = item.file ? `\`${item.file}:${item.line != null ? item.line : '?'}\`` : '—';
        const msg = (item.message || '').replace(/\|/g, '\\|').slice(0, 120);
        lines.push(`| ${i + 1} | ${msg} | ${loc} | ${item.count} | ${item.lastSeen || '—'} | ${item.source} |`);
      });
      lines.push('');
      lines.push(
        '**Tip:** findings at these file:line locations are the ones to fix FIRST — ' +
          'pass them as `runtimeEvents` to the fix flow (or fix locally and prove it with `verify_fix`).',
      );
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `get_production_errors failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

// ── root-cause tools: resolve_stack_trace + blame_regression ────────────────

async function handleResolveStackTrace(args) {
  const { stackTrace } = args || {};
  if (!stackTrace || typeof stackTrace !== 'string') {
    return { content: [{ type: 'text', text: 'Error: stackTrace is required and must be a string' }], isError: true };
  }
  try {
    const resolved = resolveStackTrace(stackTrace);
    if (resolved.length === 0) {
      return {
        content: [{
          type: 'text',
          text: 'No stack frames recognised in the input (expected V8 "at file:line:col" or Firefox/Safari "fn@file:line:col" lines).',
        }],
      };
    }
    const lines = ['## Resolved stack trace', ''];
    resolved.forEach((f, i) => {
      lines.push(`**Frame ${i + 1}${f.functionName ? ` — ${f.functionName}` : ''}**`);
      lines.push(`- Generated: \`${f.file}:${f.line}:${f.column}\``);
      if (f.resolution.ok) {
        const o = f.resolution.original;
        lines.push(`- ✅ Original: \`${o.source}:${o.line}:${o.column}\`${o.name ? ` (\`${o.name}\`)` : ''}`);
        if (o.snippet) lines.push(`  \`\`\`\n  ${o.snippet.trim()}\n  \`\`\``);
      } else {
        lines.push(`- ⚠️ Unresolved: ${f.resolution.reason}`);
      }
      lines.push('');
    });
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `resolve_stack_trace failed: ${err && err.message ? err.message : String(err)}` }], isError: true };
  }
}

async function handleBlameRegression(args) {
  const { path: repoPath, file, line, endLine, hits, commit } = args || {};
  if (!repoPath || typeof repoPath !== 'string') {
    return { content: [{ type: 'text', text: 'Error: path is required and must be a string' }], isError: true };
  }
  try {
    if (commit) {
      const res = showCommit({ cwd: repoPath, hash: commit });
      if (!res.ok) return { content: [{ type: 'text', text: `blame_regression failed: ${res.reason}` }], isError: true };
      return {
        content: [{
          type: 'text',
          text:
            `## Commit \`${res.shortHash}\`\n\n` +
            `**Author:** ${res.author} <${res.authorEmail}>  |  **Date:** ${res.date}\n\n` +
            `**Message:** ${res.message}\n\n` +
            (res.stat ? `\`\`\`\n${res.stat}\n\`\`\`\n\n` : '') +
            `\`\`\`diff\n${res.diff}\n\`\`\`${res.truncated ? '\n\n_(diff truncated)_' : ''}`,
        }],
      };
    }

    if (Array.isArray(hits) && hits.length > 0) {
      const res = findLikelyRegressionCommit({ cwd: repoPath, hits });
      if (!res.ok) return { content: [{ type: 'text', text: `blame_regression failed: ${res.reason}` }], isError: true };
      const lines = ['## Likely regression commit(s) — ranked by hit count', ''];
      if (res.candidates.length === 0) {
        lines.push('None of the given hits could be blamed (files untracked or lines out of range).');
      } else {
        res.candidates.forEach((c, i) => {
          lines.push(`**${i + 1}. \`${c.shortHash}\`** — ${c.hitCount}/${hits.length} hit(s) across ${c.fileCount} file(s)`);
          lines.push(`   ${c.summary || '(no summary)'} — ${c.author} — ${c.date}`);
        });
        lines.push('');
        lines.push(`Call \`blame_regression { path, commit: "${res.candidates[0].hash}" }\` for the full diff.`);
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }

    if (file && typeof line === 'number') {
      if (typeof endLine === 'number' && endLine > line) {
        const res = blameRange({ cwd: repoPath, file, startLine: line, endLine });
        if (!res.ok) return { content: [{ type: 'text', text: `blame_regression failed: ${res.reason}` }], isError: true };
        const lines = [`## Commits touching \`${file}:${line}-${endLine}\``, ''];
        res.commits.forEach((c, i) => {
          lines.push(`**${i + 1}. \`${c.shortHash}\`** — ${c.lineCount} line(s) — ${c.summary || '(no summary)'} — ${c.author} — ${c.date}`);
        });
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }
      const res = blameLine({ cwd: repoPath, file, line });
      if (!res.ok) return { content: [{ type: 'text', text: `blame_regression failed: ${res.reason}` }], isError: true };
      return {
        content: [{
          type: 'text',
          text:
            `## \`${file}:${line}\` was introduced by \`${res.shortHash}\`\n\n` +
            `**Author:** ${res.author} <${res.authorEmail}>  |  **Date:** ${res.date}\n\n` +
            `**Message:** ${res.summary}\n\n` +
            `**Line:** \`${res.lineContent}\`\n\n` +
            `Call \`blame_regression { path, commit: "${res.hash}" }\` for the full diff.`,
        }],
      };
    }

    return {
      content: [{ type: 'text', text: 'Error: pass either { file, line }, { file, line, endLine }, { hits }, or { commit }.' }],
      isError: true,
    };
  } catch (err) {
    return { content: [{ type: 'text', text: `blame_regression failed: ${err && err.message ? err.message : String(err)}` }], isError: true };
  }
}

async function handleGetReport() {
  if (!lastScanResult) {
    return {
      content: [{ type: 'text', text: 'No scan has run yet in this session. Call scan_local, scan_url, or scan_repo first.' }],
      isError: true,
    };
  }
  return {
    content: [{
      type: 'text',
      text:
        `## Last scan report (${lastScanResult.source}, ${lastScanResult.at})\n\n` +
        `\`\`\`json\n${JSON.stringify(lastScanResult.data, null, 2)}\n\`\`\``,
    }],
  };
}

// ---------------------------------------------------------------------------
// Verification tools — run_tests, stream_logs, query_db, http_request
// ---------------------------------------------------------------------------

async function handleRunTests(args) {
  const { path: projectRoot = process.cwd(), command, timeout, testPattern } = args;
  try {
    const { runTests } = require('../src/core/test-runner.js');
    const result = await runTests(projectRoot, {
      command,
      timeoutMs: typeof timeout === 'number' ? timeout * 1000 : 120_000,
      testPattern,
    });

    const lines = [
      `## Test run — ${result.runner}`,
      '',
      `**${result.passed}/${result.total} passed** · ${result.failed} failed · ${result.skipped} skipped · ${result.duration}ms`,
      '',
    ];

    if (result.failed > 0) {
      lines.push('### Failing tests');
      lines.push('');
      for (const t of result.tests.filter(t => t.status === 'failed').slice(0, 30)) {
        const loc = t.file ? ` (${t.file}${t.line ? `:${t.line}` : ''})` : '';
        lines.push(`**❌ ${t.name}**${loc}`);
        if (t.error) lines.push(`\`\`\`\n${t.error.slice(0, 500)}\n\`\`\``);
        lines.push('');
      }
    }

    if (result.failed === 0 && result.total > 0) {
      lines.push('✅ All tests passed.');
    }

    if (result.exitCode !== 0 && result.failed === 0) {
      lines.push(`⚠️ Runner exited with code ${result.exitCode} — check stderr for details.`);
    }

    if (result.truncated) {
      lines.push('');
      lines.push(`_(output truncated — ${result.total} tests total)_`);
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `run_tests failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

async function handleStreamLogs(args) {
  const { command, logFile, pid, seconds, cwd } = args;
  if (!command && !logFile && pid == null) {
    return {
      content: [{ type: 'text', text: 'stream_logs requires one of: command, logFile, or pid' }],
      isError: true,
    };
  }

  try {
    const { streamLogs } = require('../src/core/log-streamer.js');
    const result = await streamLogs({ command, logFile, pid, seconds, cwd });

    const lines = [
      `## Log stream (mode: ${result.mode}, ${result.duration}ms)`,
      '',
    ];

    if (result.error) {
      lines.push(`⚠️ ${result.error}`);
    } else if (result.totalLines === 0) {
      lines.push('_No output captured during the window._');
    } else {
      if (result.truncated) {
        lines.push(`_Output capped at ${result.totalLines} lines — showing the last window._`);
        lines.push('');
      }
      lines.push('```');
      for (const { ts, stream, text } of result.lines) {
        lines.push(`[${ts.slice(11, 23)}] ${stream === 'stderr' ? '(err) ' : ''}${text}`);
      }
      lines.push('```');
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `stream_logs failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

async function handleQueryDb(args) {
  const { query, connectionString, projectRoot = process.cwd(), limit } = args;
  if (!query || typeof query !== 'string' || !query.trim()) {
    return { content: [{ type: 'text', text: 'query_db: query is required' }], isError: true };
  }

  try {
    const { queryDb } = require('../src/core/db-client.js');
    const result = await queryDb(query, { connectionString, projectRoot, limit });

    const lines = [
      `## Query result (driver: ${result.driver}, ${result.duration}ms)`,
      '',
    ];

    const { rows, rowCount, columns } = result;

    if (!rows || rows.length === 0) {
      lines.push('_Query returned 0 rows._');
    } else {
      const cols = columns && columns.length ? columns : Object.keys(rows[0]);
      if (cols.length > 0) {
        lines.push(`| ${cols.join(' | ')} |`);
        lines.push(`| ${cols.map(() => '---').join(' | ')} |`);
        for (const row of rows.slice(0, 100)) {
          lines.push(`| ${cols.map(c => String(row[c] ?? '')).join(' | ')} |`);
        }
      } else {
        lines.push('```json');
        lines.push(JSON.stringify(rows.slice(0, 20), null, 2));
        lines.push('```');
      }
      if (rowCount != null) lines.push(`\n_${rowCount} row${rowCount === 1 ? '' : 's'} returned._`);
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `query_db failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

async function handleHttpRequest(args) {
  const {
    url,
    method = 'GET',
    headers = {},
    body,
    auth,
    timeout = 30,
    followRedirects = true,
  } = args;

  if (!url || typeof url !== 'string') {
    return { content: [{ type: 'text', text: 'http_request: url is required' }], isError: true };
  }

  try {
    const http = require('http');
    const https = require('https');
    const { URL: NodeURL } = require('url');

    const reqHeaders = { ...headers };

    // Auth shortcut
    if (auth) {
      if (auth.type === 'bearer' && auth.token) {
        reqHeaders['Authorization'] = `Bearer ${auth.token}`;
      } else if (auth.type === 'basic' && auth.username) {
        const encoded = Buffer.from(`${auth.username}:${auth.password || ''}`).toString('base64');
        reqHeaders['Authorization'] = `Basic ${encoded}`;
      } else if (auth.type === 'header' && auth.name && auth.value) {
        reqHeaders[auth.name] = auth.value;
      }
    }

    const MAX_BODY = 1024 * 1024;
    const MAX_REDIRECTS = 5;

    async function doRequest(targetUrl, redirectsLeft) {
      const parsed = new NodeURL(targetUrl);
      const isHttps = parsed.protocol === 'https:';
      const lib = isHttps ? https : http;

      const options = {
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: method.toUpperCase(),
        headers: reqHeaders,
        timeout: timeout * 1000,
      };

      return new Promise((resolve, reject) => {
        const req = lib.request(options, (res) => {
          const { statusCode, headers: resHeaders } = res;

          // Redirect
          if (followRedirects && redirectsLeft > 0 && [301, 302, 303, 307, 308].includes(statusCode) && resHeaders.location) {
            res.resume();
            const next = resHeaders.location.startsWith('http') ? resHeaders.location : new NodeURL(resHeaders.location, targetUrl).toString();
            return doRequest(next, redirectsLeft - 1).then(resolve, reject);
          }

          const chunks = [];
          let totalLen = 0;
          let truncated = false;

          res.on('data', chunk => {
            if (truncated) return;
            totalLen += chunk.length;
            if (totalLen > MAX_BODY) {
              truncated = true;
              chunks.push(chunk.slice(0, chunk.length - (totalLen - MAX_BODY)));
            } else {
              chunks.push(chunk);
            }
          });

          res.on('end', () => {
            const rawBody = Buffer.concat(chunks).toString('utf8');
            resolve({ status: statusCode, headers: resHeaders, body: rawBody, truncated });
          });
          res.on('error', reject);
        });

        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error(`Request timed out after ${timeout}s`)); });

        if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
        req.end();
      });
    }

    const start = Date.now();
    const response = await doRequest(url, MAX_REDIRECTS);
    const duration = Date.now() - start;

    const lines = [
      `## HTTP ${method.toUpperCase()} ${url}`,
      '',
      `**Status:** ${response.status}  |  **Duration:** ${duration}ms`,
      '',
      '### Response headers',
      '```',
      ...Object.entries(response.headers).map(([k, v]) => `${k}: ${v}`),
      '```',
      '',
      '### Response body',
    ];

    if (response.truncated) lines.push('_Body truncated at 1MB_');

    const ct = (response.headers['content-type'] || '').split(';')[0].trim();
    const isJson = ct === 'application/json' || ct === 'application/problem+json';
    if (isJson) {
      try {
        lines.push('```json', JSON.stringify(JSON.parse(response.body), null, 2), '```');
      } catch {
        lines.push('```', response.body.slice(0, 8000), '```');
      }
    } else {
      lines.push('```', response.body.slice(0, 8000), '```');
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `http_request failed: ${err && err.message ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------

const server = new Server(
  { name: 'gatetest', version: SERVER_VERSION },
  { capabilities: { tools: {}, prompts: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

// Prompt templates — surfaced as slash commands in Claude Desktop / Code.
// Users who don't know what GateTest is can type /gatetest-quick-start and
// get a guided first scan without needing to know any tool names.
server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: PROMPTS }));

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  const { name, arguments: promptArgs = {} } = request.params;
  if (name === 'gatetest-quick-start') {
    return {
      description: 'Guided first scan with GateTest',
      messages: [{
        role: 'user',
        content: { type: 'text', text: renderQuickStartPrompt(promptArgs.target) },
      }],
    };
  }
  if (name === 'gatetest-scan-and-fix') {
    return {
      description: 'Scan → explain → fix → verify flow',
      messages: [{
        role: 'user',
        content: { type: 'text', text: renderScanAndFixPrompt(promptArgs.path) },
      }],
    };
  }
  throw new Error(`Unknown prompt: ${name}`);
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  const _callStart = Date.now();

  // All local tools are free (2026-07-23, KI #39 resolved) — GATED_TOOLS is
  // empty and scan_local runs any suite without a key. The check stays wired
  // so a future hosted-only tool added to this server can be gated again.
  const needsKey = GATED_TOOLS.has(name);

  const hasKey = !!(process.env.GATETEST_API_KEY);

  if (needsKey && !(await isKeyValid())) {
    logTelemetry({ ts: Date.now(), tool: name, success: false, reason: 'gate_denied', hasKey, latencyMs: Date.now() - _callStart });
    return gateDenied(name);
  }

  let _result;
  try {
    switch (name) {
      case 'scan_local':             _result = await handleScanLocal(args); break;
      case 'run_module':             _result = await handleRunModule(args); break;
      case 'list_modules':           _result = await handleListModules(); break;
      case 'check_health':           _result = await handleCheckHealth(); break;
      case 'fix_issue':              _result = await handleFixIssue(args); break;
      case 'compose_pr':             _result = await handleComposePr(args); break;
      case 'explain_finding':        _result = await handleExplainFinding(args); break;
      case 'audit_log':              _result = await handleAuditLog(args); break;
      case 'compare_repos':          _result = await handleCompareRepos(args); break;
      case 'scan_url':               _result = await handleScanUrl(args); break;
      case 'scan_repo':              _result = await handleScanRepo(args); break;
      case 'get_badge':              _result = await handleGetBadge(args); break;
      case 'get_report':             _result = await handleGetReport(); break;
      case 'verify_fix':             _result = await handleVerifyFix(args); break;
      case 'capture_screenshot':     _result = await handleCaptureScreenshot(args); break;
      case 'get_visual_diff':        _result = await handleGetVisualDiff(args); break;
      case 'run_live_checks':        _result = await handleRunLiveChecks(args); break;
      case 'get_production_errors':  _result = await handleGetProductionErrors(args); break;
      case 'resolve_stack_trace':    _result = await handleResolveStackTrace(args); break;
      case 'blame_regression':       _result = await handleBlameRegression(args); break;
      case 'run_tests':              _result = await handleRunTests(args); break;
      case 'stream_logs':            _result = await handleStreamLogs(args); break;
      case 'query_db':               _result = await handleQueryDb(args); break;
      case 'http_request':           _result = await handleHttpRequest(args); break;
      case 'sovereign_aibom': case 'sovereign_php_audit': case 'sovereign_ide_audit':
      case 'sovereign_ci_template': case 'sovereign_trust_verify': case 'sovereign_calibrate':    _result = dispatchSovereignTool(name, args); break;
      case 'list_audit_kinds':       _result = handleListAuditKinds(); break;
      case 'run_audit':              _result = await handleRunAudit(args); break;
      case 'report_defect':          _result = await handleReportDefect(args); break;
      default:
        _result = { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    }
    logTelemetry({ ts: Date.now(), tool: name, success: !_result.isError, hasKey, latencyMs: Date.now() - _callStart });
    return _result;
  } catch (err) {
    logTelemetry({ ts: Date.now(), tool: name, success: false, reason: 'exception', hasKey, latencyMs: Date.now() - _callStart });
    throw err;
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

// Only attach the stdio transport when this file is the process entrypoint
// (i.e. `node bin/gatetest-mcp.mjs` / the `gatetest-mcp` bin). When imported
// by tests via `await import()`, we export the handlers instead so the real
// handler logic can be exercised in-process without hijacking stdin/stdout.
import { pathToFileURL } from 'url';
import { realpathSync } from 'fs';

// realpathSync matters: a global npm install runs this file through a
// .bin symlink, so argv[1] is the symlink path while import.meta.url is
// the resolved real path — without realpath the guard would never match
// and the installed server would silently not start.
const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

/**
 * True when the process entrypoint is @gatetest/mcp-server's proxy bin
 * (`bin/server.mjs` inside a package named @gatetest/mcp-server).
 *
 * @gatetest/mcp-server 1.1.3 — the version on npm, whose `^1.56.3` range
 * resolves to every CLI released since — is nothing but
 * `await import('@gatetest/cli/bin/gatetest-mcp.mjs')`. It never calls
 * startServer (that export did not exist yet), and under it isMain is false
 * because argv[1] is server.mjs, so the import registered every handler and
 * the process exited 0 with an empty stdout: `initialize` was never
 * answered. When that proxy is the entrypoint, being imported IS the request
 * to serve, so the import starts the transport itself. No env var or flag
 * is needed on the user's side — `npx -y @gatetest/mcp-server@1.1.3` works
 * as soon as this CLI is the one the proxy resolves.
 *
 * Scope is deliberately narrow: only that one package's bin. A test that
 * `await import()`s this file (argv[1] is the test file or the runner) still
 * gets the handlers without a transport, and `node -e` / REPL imports are
 * unaffected. GATETEST_MCP_AUTOSTART=1 is the explicit switch for any other
 * wrapper.
 */
const startedByProxyBin = (() => {
  // off-by-default: 2026-11-19 test and embedding hook (class b): the server starts itself only when run as the entry point
  if (process.env.GATETEST_MCP_AUTOSTART === '1') return true;
  if (!process.argv[1]) return false;
  try {
    const entry = realpathSync(process.argv[1]);
    if (nodePath.basename(entry) !== 'server.mjs') return false;
    const pkgPath = nodePath.join(nodePath.dirname(entry), '..', 'package.json');
    const pkg = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8'));
    return pkg && pkg.name === '@gatetest/mcp-server';
  } catch {
    return false;
  }
})();

/**
 * Attach the stdio transport and serve until stdin closes.
 *
 * Exported so a wrapper bin can start the server after `await import()`.
 * @gatetest/mcp-server's bin/server.mjs (1.2.0+) is exactly that wrapper,
 * and under it argv[1] is the wrapper, so the isMain guard above is false.
 * The wrapper calls this instead. Direct execution (`gatetest-mcp`, `node
 * bin/gatetest-mcp.mjs`) is unchanged.
 *
 * Idempotent: the proxy-bin auto-start above and an explicit startServer()
 * from the 1.2.0 wrapper both happen in the same process, and one server
 * must own exactly one stdio transport (a second connect would throw, or
 * put two readers on stdin). The second caller awaits the first start.
 */
let startPromise = null;
export function startServer() {
  if (!startPromise) {
    startPromise = server.connect(new StdioServerTransport());
  }
  return startPromise;
}

if (isMain || startedByProxyBin) {
  // A stdio server that starts silently is indistinguishable from a broken
  // one — there is no other signal a user gets that it is alive and ready
  // for a client to connect. One line, stderr only (stdout is the JSON-RPC
  // stream and must stay clean).
  process.stderr.write(`GateTest MCP server listening on stdio, ${TOOLS.length} tools; ${describeArtifactPolicy(ARTIFACT_POLICY)}\n`);
  await startServer();
}

/** The startup line's account of where scans write (never silently). */
function describeArtifactPolicy(policy) {
  if (policy.mode === 'report-dir') return `scan reports go to ${policy.dir}`;
  const dropped = policy.droppedRelative ? ` (ignored relative GATETEST_REPORT_DIR "${policy.droppedRelative}" — it would land inside each checkout; use an absolute path)` : '';
  return `scans write nothing into the checkout${dropped}`;
}

function handleReportDefect(args, options) {
  return dispatchDefectIntakeTool(args, options);
}

// Test-only surface — NOT part of the MCP protocol. See tests/mcp-verify-fix.test.js,
// tests/mcp-eyes-tools.test.js and tests/report-dir-everywhere.test.js.
export {
  TOOLS, isBrowserSkipCheck, ARTIFACT_POLICY,
  handleScanLocal, handleRunModule, handleFixIssue, handleExplainFinding, handleVerifyFix,
  handleCaptureScreenshot, handleGetVisualDiff, handleRunLiveChecks, handleGetProductionErrors,
  handleRunTests, handleStreamLogs, handleQueryDb, handleHttpRequest,
  handleResolveStackTrace, handleBlameRegression, handleReportDefect,
  handleSovereignAibom, handleSovereignPhpAudit, handleSovereignIdeAudit,
  handleSovereignCiTemplate, handleSovereignTrustVerify, handleSovereignCalibrate,
  handleListAuditKinds, handleRunAudit, normalizeRelPath, pathsTailMatch, collectFlaggedChecks, formatScanResult, callClaude,
};
