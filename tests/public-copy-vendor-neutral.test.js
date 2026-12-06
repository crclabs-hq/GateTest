// =============================================================================
// PUBLIC COPY IS VENDOR-NEUTRAL — no AI vendor or model name on any surface a
// customer or reviewer can read.
// =============================================================================
// Rule (2026-09-14): the site, the READMEs, the marketplace listings, the
// action, the extension, the CLI upsell text — nothing public says which AI
// vendor the engine is built on or which model runs where. Capability
// language only ("the fix engine", "AI-powered", "deeper analysis on the
// fix tiers").
//
// Rule (2026-09-15, owner): the WEBSITE never names an AI vendor at all — not
// the vendor, not a model, not the vendor's chat product or its MCP clients.
// The site says "AI" / "your AI client" / "your MCP client". /pricing had
// "use GateTest from claude.ai on web and mobile" and the old guard admitted
// it as a client-install mention; the website scope is now strict.
//
// What IS allowed, and why (every entry is deliberate — add to the list only
// with a reason):
//   - MCP *client* names in install instructions on the NON-website surfaces
//     (npm READMEs, the CLI help, the extension). A user with that client
//     needs to know the server installs there, the same way Cursor and
//     Windsurf are named. ("Claude Code", "Claude Desktop", `claude mcp add …`,
//     the `.claude` config paths.) Never on website/** — the site uses the
//     generic `mcpServers` config block and "your AI client".
//   - Env var names and key-acquisition URLs on the bring-your-own-key paths
//     (`ANTHROPIC_API_KEY`, console.anthropic.com). The CLI/Action/local MCP
//     server run on the customer's own key; the copy must say where to get
//     one. Renaming the variable is a breaking change.
//   - Crawler user-agents in robots.ts (ClaudeBot etc.) — those are the bots'
//     names, not ours.
//   - Code identifiers (`claudeCompliance` is a module id and renaming it
//     changes finding ids; `askClaude`, `anthropicApiUrl`, …) and file names
//     (`CLAUDE.md`, `.claude/`). These are stripped as tokens, not prose.
//   - Legal documents (privacy, DPA, terms) name the sub-processors; /trust renders the list from legal/_facts and keeps prose neutral.
//     That is a disclosure obligation, so those files are out of this guard.
//
// Anything else — "powered by Claude", "Sonnet 5 everywhere else", "Fable on
// the fix tiers", "Anthropic Claude", "claude.ai web and mobile" — fails with
// file:line.
//
// Engine output (2026-09-14, follow-up to the public-copy sweep): the strings
// the engine itself writes for a customer — finding text in the JSON/HTML
// reports, MCP tool results, the fix-PR and CI-fixer PR bodies, the forensic /
// correlation / executive-summary markdown, the `--model` labels printed on a
// bad choice — are in scope too. "Claude API error", "Claude call failed for
// this hunk" and "Powered by Claude" all reached customers through those.
// The renderers live in website/app/lib and are mirrored into lib/ by
// scripts/sync-lib.js and hand-copied into packages/mcp-server/, so every copy
// is listed.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// Scope — rendered-source level. Everything here is read by a customer, a
// reviewer, an npm/Marketplace visitor, or an MCP client.
// ---------------------------------------------------------------------------
const SCOPE_DIRS = [
  'website/app',            // pages, components, layout metadata, OG images, robots, sitemap
  'website/public',         // static files served as-is (manifest, security.txt, logos.html)
  'src/reporters',          // console upsell footers etc.
  'vscode-extension/src',
  'vscode-extension/engine', // the in-process engine bridge + worker shipped in the vsix
  'wp-plugin',
  'integrations/github-actions',
  'docs/marketplace',
];
const SCOPE_FILES = [
  'README.md',
  'action.yml',
  'server.json',
  // Registry and package metadata: the MCP registry and npm render these descriptions as the listing.
  'packages/mcp-server/server.json',
  'packages/mcp-server/README.md',
  'packages/mcp-server/package.json',
  'packages/mcp-remote/README.md',
  'packages/mcp-remote/package.json',
  'integrations/README.md',
  'integrations/scripts/install.sh',
  'integrations/marketplace/listing.md',
  'vscode-extension/package.json',
  'bin/gatetest.js',
  'bin/gatetest-mcp.mjs',
  'src/core/doctor.js',                     // `gatetest --doctor` output: every hint a customer reads
  'website/app/lib/support/copy.js',       // the support agent's fixed replies reach the customer
  'website/app/lib/support/ticket.js',     // the hand-off ticket a person reads
  'website/app/lib/checkout-tiers.ts',     // tier descriptions render on /checkout and on the Stripe receipt
  'website/app/lib/mcp-remote-core.cjs',   // hosted MCP tool descriptions + server instructions, shown by every MCP client
  // Engine output — what the engine writes for a customer (see the header).
  'src/ai-loop.js',                         // printed scan report for an AI assistant
  'src/core/engine-models.js',              // `--model` labels printed on a bad choice
  'src/core/cli-fix-orchestrator.js',       // per-file fix failure reasons
  'src/core/direct-repair.js',              // skip reasons in the repair report
  'src/core/bidirectional-test-gate.js',    // timeout error text
  'src/modules/fake-fix-detector.js',       // finding titles/explanations in the reports
  'lib/ai-ci-fixer-core.js',                // CI-fixer PR / issue bodies
  'lib/ai-ci-fixer-claude.js',              // CI-fixer error text (lastError in the issue body) and stderr log lines
  'lib/ai-ci-fixer-diagnose.js',
  'lib/nuclear-diagnoser.js',               // synced from website/app/lib — explain_finding text, forensic markdown
  'lib/pr-composer.js',                     // synced from website/app/lib — compose_pr / fix PR body
  'packages/mcp-server/nuclear-diagnoser.js', // hand copies of the two above
  'packages/mcp-server/pr-composer.js',
  'packages/mcp-server/bin/server.mjs',
  'website/app/lib/engine-models.js',       // twin of src/core/engine-models.js
  'website/app/lib/nuclear-diagnoser.js',
  'website/app/lib/pr-composer.js',
  'website/app/lib/cross-finding-correlator.js', // correlation markdown
  'website/app/lib/executive-summary.js',   // executive-summary markdown
  'website/app/lib/architecture-annotator.js', // architecture PR comment
  'website/app/lib/pair-review.js',         // pair-review PR footer
  'website/app/lib/test-generator.js',      // regression-test skip reasons rendered into the PR
];
// Excluded from SCOPE_DIRS walks, with the reason.
const EXCLUDE = [
  /^website\/app\/lib\//,            // internal libs; the customer-facing ones are added back explicitly above
  /^website\/app\/api\//,            // route internals (identifiers, upstream calls); customer-facing messages are covered by the tests below
  /^website\/app\/admin\//,          // admin-only UI behind auth
  /^website\/app\/legal\//,          // sub-processor disclosures must name vendors
  // /trust is scanned (2026-11-22): its prose is neutral; only the sub-processor lookup key is allowed (FILE_ALLOW)
  /^website\/app\/data\/changelog\.json$/, // commit titles — history, out of scope
  /\.(png|jpg|jpeg|ico|svg|woff2?|lock)$/,
];
const SCAN_EXT = /\.(tsx?|jsx?|mjs|cjs|md|txt|json|yml|yaml|sh|php|html|xml)$/;

// The website is the strict surface: no client names, no chat-product names.
const WEBSITE = /^website\//;

// Forbidden vendor/model names, the global allowlist and the identifier
// stripper live in tests/helpers/vendor-names.js (shared with
// tests/onboarding-copy-guard.test.js). Client-name and per-file entries
// below apply only to this guarded scope.
const { FORBIDDEN, GLOBAL_ALLOW, stripIdentifiers } = require('./helpers/vendor-names');

// MCP clients the user installs the server into — admitted on the npm /
// Marketplace / CLI surfaces only. The website never names them (2026-09-15);
// it shows the generic `mcpServers` config block and says "your AI client".
// `claude.ai` is in NO list: it is the vendor's chat product, not a client the
// user installs anything into, and it is what /pricing leaked.
const CLIENT_NAME_ALLOW = [
  'Claude Code', 'Claude Desktop', 'claude mcp add',
  "'Claude Code'", '.claude.json', '.claude/', 'claude_desktop_config',
];
// The `--model` VALUES — exact ids and their aliases — are the API contract a
// user passes on the CLI / MCP `model` arg. Quoted, so only the literal value
// tokens are admitted; the labels beside them are prose and are pinned neutral
// by the "engine output" tests below.
const MODEL_VALUE_TOKENS = [
  "'claude-sonnet-5'", "'claude-opus-5'", "'claude-opus-4-8'", "'claude-fable-5'", "'claude-mythos-5'", "'claude-haiku-4-5'",
  "'sonnet'", "'sonnet-5'", "'opus'", "'opus-5'", "'opus-4-8'", "'opus-4.8'", "'fable'", "'fable-5'",
  // The support agent's two model ids (website/app/lib/engine-models.js SUPPORT_MODEL /
  // SUPPORT_ESCALATION_MODEL) — request values, never rendered.
  "'claude-haiku-5-5'", "'claude-opus-5-5'",
];
const FILE_ALLOW = {
  // `--model` alias values are CLI flag values, not prose. The descriptions
  // around them are capability language.
  'bin/gatetest.js': ['sonnet (default) | opus | fable', 'fable is the most capable at'],
  'bin/gatetest-mcp.mjs': ['sonnet | opus | fable', 'sonnet (default — fastest, cheapest)', 'fable (the most capable', 'opus (sits between)'],
  // Config keys / values for the MCP client auto-configuration — the IDE ids.
  'vscode-extension/src/extension.ts': ["'claude'", 'claude:'],
  // The model allow-list tables: ids + aliases are values, not prose.
  'src/core/engine-models.js': MODEL_VALUE_TOKENS,
  'website/app/lib/engine-models.js': MODEL_VALUE_TOKENS,
  'src/modules/fake-fix-detector.js': MODEL_VALUE_TOKENS,
  // `'claude'` is the fix-telemetry layer id (src/core/fix-telemetry.js
  // VALID_LAYERS) / the direct-repair strategy id — an enum value stored in
  // telemetry JSON, never rendered as prose.
  'src/core/cli-fix-orchestrator.js': ["'claude'"],
  'src/core/direct-repair.js': ["'claude'"],
  // The doctor's live key probe sends a request value; it is never printed.
  'src/core/doctor.js': ["'claude-sonnet-5'"],
  'website/app/trust/trust-content-2.ts': ['vendor("Anthropic")'],
};

function allowFor(rel) {
  return [...GLOBAL_ALLOW, ...(WEBSITE.test(rel) ? [] : CLIENT_NAME_ALLOW), ...(FILE_ALLOW[rel] || [])];
}

// Comments in source files are not rendered. Strip them so a `// see CLAUDE.md`
// or a historical note does not fail the guard; prose in strings/JSX stays.
// Only comment shapes that START a line (or follow a statement) are stripped —
// a `/*` or `//` inside a string or a URL is left alone so a glob or a link in
// prose cannot swallow the text after it. A `/* … */` that follows a statement
// character (`} catch { /* error-ok — … */ }`) is treated like the `//` case.
function stripComments(rel, src) {
  if (/\.(tsx?|jsx?|mjs|cjs|php)$/.test(rel)) {
    return src
      .replace(/^[ \t]*\{?\/\*[\s\S]*?\*\/\}?/gm, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/^[ \t]*\/\/[^\n]*/gm, '')
      .replace(/([;{}(,])[ \t]*\/\/[^\n]*/g, (_, pre) => pre)
      .replace(/([;{}(,])[ \t]*\/\*[\s\S]*?\*\//g, (_, pre) => pre);
  }
  return src;
}

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function scopeFiles() {
  const files = new Set();
  for (const d of SCOPE_DIRS) {
    const abs = path.join(ROOT, d);
    if (!fs.existsSync(abs)) continue;
    for (const f of walk(abs, [])) {
      const rel = path.relative(ROOT, f).replace(/\\/g, '/');
      if (!SCAN_EXT.test(rel)) continue;
      if (EXCLUDE.some((re) => re.test(rel))) continue;
      files.add(rel);
    }
  }
  for (const f of SCOPE_FILES) if (fs.existsSync(path.join(ROOT, f))) files.add(f);
  return [...files].sort();
}

// The guard applied to one string as if it lived at `rel`.
function neutralise(rel, src) {
  for (const a of allowFor(rel)) src = src.split(a).join(' ');
  return stripIdentifiers(src);
}

function offendersIn(rel) {
  const src = neutralise(rel, stripComments(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8')));
  const out = [];
  src.split('\n').forEach((line, i) => {
    const m = line.match(FORBIDDEN);
    if (m) out.push(`${rel}:${i + 1}: "${m[0]}" — ${line.trim().slice(0, 120)}`);
  });
  return out;
}

describe('public copy is vendor-neutral', () => {
  const files = scopeFiles();

  it('the scope is populated (anti-vacuity)', () => {
    assert.ok(files.length > 100, `expected >100 scoped files, got ${files.length}`);
    for (const must of ['website/app/page.tsx', 'website/app/layout.tsx', 'website/app/components/HeroScan.tsx',
      'website/app/mcp/page.tsx', 'website/app/how-it-works/page.tsx', 'website/app/llms.txt/route.ts',
      'website/app/robots.ts', 'README.md', 'action.yml', 'packages/mcp-server/README.md',
      'integrations/github-actions/gatetest-gate.yml', 'wp-plugin/readme.txt', 'vscode-extension/package.json', 'server.json', 'packages/mcp-server/server.json', 'packages/mcp-server/package.json', 'packages/mcp-remote/package.json',
      'src/reporters/console-reporter.js', 'bin/gatetest.js',
      // the website's pricing / checkout copy — where "claude.ai" leaked (2026-09-15)
      'website/app/components/Pricing.tsx', 'website/app/pricing/page.tsx', 'website/app/lib/checkout-tiers.ts',
      'website/app/checkout/success/page.tsx',
      'website/app/components/site-nav.ts', 'website/app/lib/mcp-remote-core.cjs', 'website/public/manifest.json',
      // engine output
      'src/modules/fake-fix-detector.js', 'lib/ai-ci-fixer-core.js', 'lib/nuclear-diagnoser.js', 'lib/pr-composer.js',
      'packages/mcp-server/nuclear-diagnoser.js', 'website/app/lib/executive-summary.js']) {
      assert.ok(files.includes(must), `${must} must be in scope`);
    }
  });

  it('no vendor or model name survives on any public surface', () => {
    const offenders = files.flatMap(offendersIn);
    assert.deepStrictEqual(offenders, [],
      `vendor/model names on public surfaces (rewrite as capability language, or add a justified allowlist entry):\n  ${offenders.join('\n  ')}`);
  });

  it('POSITIVE CONTROL: the matcher catches the phrases the rule exists for', () => {
    const cases = [
      'Built on Claude — Fable 5 on the fix tiers, Sonnet 5 everywhere else.',
      'AI code review (Claude reads your code)',
      'AI layer: Anthropic Claude',
      'a second Claude pair-reviews every fix',
      'powered by Claude',
      'Opus 4.8 sits between',
      'consensus pass with OpenAI',
      'gpt-5 second opinion',
      // the vendor's chat product is not a client-install mention, anywhere
      'use GateTest from claude.ai web/mobile or locked-down machines',
    ];
    for (const rel of ['README.md', 'website/app/components/Pricing.tsx']) {
      for (const c of cases) assert.match(neutralise(rel, c), FORBIDDEN, `matcher must flag in ${rel}: ${c}`);
    }
  });

  it('POSITIVE CONTROL (website): the copy that leaked on 2026-09-15 fails on every website path', () => {
    const cases = [
      'use GateTest from claude.ai on web and mobile — no terminal, no npm, nothing installed.',
      'Works in claude.ai web + mobile (and locked-down machines)',
      'the hosted tools light up in claude.ai.',
      'Add to Claude Code in 30 seconds',
      'in Claude Code, Cursor, Windsurf, and any MCP agent.',
      'Claude Desktop App',
      'claude mcp add gatetest -- npx -y @gatetest/mcp-server',
      'paste-ready for Claude Code',
    ];
    for (const rel of ['website/app/components/Pricing.tsx', 'website/app/mcp/page.tsx', 'website/app/lib/checkout-tiers.ts', 'website/public/logos.html']) {
      for (const c of cases) assert.match(neutralise(rel, c), FORBIDDEN, `website copy must flag in ${rel}: ${c}`);
    }
  });

  it('NEGATIVE CONTROL: the allowlist admits env vars, crawlers and identifiers everywhere, and client-install mentions off the website only', () => {
    const everywhere = [
      'Requires ANTHROPIC_API_KEY. Get one at console.anthropic.com',
      'const r = await askClaude(prompt); anthropicApiUrl(); claudeError',
      'user-agent: ClaudeBot',
      'the claudeCompliance module',
      '// see CLAUDE.md',
      // what the website says instead of naming a client
      'use GateTest from your AI client on web and mobile',
      'Works from web + mobile AI clients (and locked-down machines)',
      '{ "mcpServers": { "gatetest": { "command": "npx", "args": ["-y", "@gatetest/mcp-server"] } } }',
      'Works with any MCP-compatible AI — Cursor, Windsurf, Continue, Cline, and CLI agents.',
    ];
    const offWebsiteOnly = [
      'claude mcp add gatetest -- npx -y @gatetest/mcp-server',
      'Works with Claude Code, Cursor, Windsurf, Continue, and Cline.',
      'Claude Desktop → Settings → Developer → Edit Config (claude_desktop_config.json)',
    ];
    for (const c of everywhere) {
      for (const rel of ['README.md', 'website/app/mcp/page.tsx']) {
        assert.ok(!FORBIDDEN.test(neutralise(rel, c)), `allowlist must admit in ${rel}: ${c} → ${neutralise(rel, c)}`);
      }
    }
    for (const c of offWebsiteOnly) {
      assert.ok(!FORBIDDEN.test(neutralise('packages/mcp-server/README.md', c)), `client-install mention must be admitted off the website: ${c}`);
      assert.match(neutralise('website/app/mcp/page.tsx', c), FORBIDDEN, `client-install mention must be flagged on the website: ${c}`);
    }
  });

  it('the allowlist is not hiding prose (every entry is a client name, env var, URL, crawler, or identifier)', () => {
    for (const a of [...GLOBAL_ALLOW, ...CLIENT_NAME_ALLOW]) {
      assert.ok(!/\b(powered|built on|uses|model|fable|sonnet|opus)\b/i.test(a), `allowlist entry reads like prose: ${a}`);
    }
  });

  it("the vendor's chat product is in no allowlist (it is not a client the user installs into)", () => {
    const all = [...GLOBAL_ALLOW, ...CLIENT_NAME_ALLOW, ...Object.values(FILE_ALLOW).flat()];
    assert.deepStrictEqual(all.filter((a) => /claude\.ai/i.test(a)), []);
  });
});

// ---------------------------------------------------------------------------
// Customer-facing API strings. The route files are excluded from the source
// walk (their internals are identifiers and upstream calls), so the messages
// that reach a paying customer are pinned here instead.
// ---------------------------------------------------------------------------
describe('customer-facing API messages are vendor-neutral', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  it('/api/scan/fix retry / degraded / syntax-gate messages do not name the vendor', () => {
    const src = read('website/app/api/scan/fix/route.ts');
    const messages = [...src.matchAll(/(?:message|error|reason|summary):\s*[`"']([^`"'\n]*)[`"']/g)].map((m) => m[1]);
    assert.ok(messages.length > 5, 'anti-vacuity: expected to find message literals');
    const bad = messages.filter((m) => FORBIDDEN.test(stripIdentifiers(m.split('ANTHROPIC_API_KEY').join(' '))));
    assert.deepStrictEqual(bad, []);
  });

  it('/api/status (public unless GATETEST_STATUS_TOKEN is set) masks vendor-named secrets behind a neutral label', () => {
    const src = read('website/app/api/status/route.ts');
    assert.match(src, /GATETEST_STATUS_TOKEN/, 'the only lock is the optional operator token — so the masking below must hold');
    // Every list that reaches the response goes through publicName().
    // One namer (review of #6490): the console id from env-catalogue.js, the
    // same name the admin Overview and /admin/secrets/<id> use — never a
    // second, route-private rename (was: AI_PROVIDER_API_KEY here, AI_API_KEY
    // on the Overview, and /admin/secrets/AI_PROVIDER_API_KEY resolved nothing).
    assert.match(src, /const publicName = \(name: string\) => catalogue\.catalogueId\(name\);/);
    assert.doesNotMatch(src, /AI_PROVIDER_API_KEY/);
    // Required-missing comes from env-catalogue ready() (admin PR #6: one definition of Ready, shared with /admin/health).
    assert.ok(src.includes('const verdict = catalogue.ready(process.env as Record<string, string | undefined>);'));
    assert.ok(src.includes('const missing = verdict.missing.map((v) => ({ name: publicName(v.name), why: v.why }));'));
    assert.ok(src.includes('const importantMissing = IMPORTANT.filter((v) => !isSet(v.name)).map((v) => ({ name: publicName(v.name), why: v.why, function: catalogue.functionOf(v.name) }));'));
    assert.ok(src.includes('const optionalMissing = catalogue.catalogueEntries().filter((e) => e.tier === "optional" && !isSet(e.name)).map((e) => publicName(e.name));'));
    // The entry itself survives (readiness probe + marketplace preflight still fail on it) — only the name is neutral.
    assert.match(src, /missing_required: missing\.map\(\(v\) => \(\{ name: v\.name, why: v\.why \}\)\)/);
    // invalid_placeholders carries names too: it goes through the same namer.
    assert.match(src, /invalid_placeholders: placeholders\.map\(\(p: \{ name: string; reason: string \}\) => \(\{ \.\.\.p, name: publicName\(p\.name\), function: catalogue\.functionOf\(p\.name\) \}\)\)/);
  });

  it('every vendor-named catalogue variable has a vendor-neutral console id that /admin/secrets/<id> resolves', () => {
    const catalogue = require(path.join(ROOT, 'website', 'app', 'lib', 'env-catalogue.js'));
    const names = [...catalogue.catalogueEntries().map((e) => e.name), 'ANTHROPIC_API_KEY'];
    for (const n of names) {
      const id = catalogue.catalogueId(n);
      assert.doesNotMatch(id, /ANTHROPIC|OPENAI|CLAUDE/i, `${n} → ${id}`);
      assert.equal(catalogue.nameForCatalogueId(id), n, `${id} resolves back to ${n}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Engine output. The model tables admit their ids as values (FILE_ALLOW), so
// the labels printed beside them — `gatetest fix --model bogus` lists every
// row as "alias  id  label" — are pinned here instead of by the source walk.
// ---------------------------------------------------------------------------
describe('engine output is vendor-neutral', () => {
  it('the `--model` labels are capability language in both engine-models twins', () => {
    for (const rel of ['src/core/engine-models.js', 'website/app/lib/engine-models.js']) {
      const { ALLOWED_FIX_MODELS } = require(path.join(ROOT, rel));
      const labels = Object.values(ALLOWED_FIX_MODELS).map((m) => m.label);
      assert.ok(labels.length >= 3, `anti-vacuity: ${rel} should list several models`);
      const bad = labels.filter((l) => FORBIDDEN.test(l));
      assert.deepStrictEqual(bad, [], `${rel}: labels must describe capability, not name a model`);
    }
  });

  it('the failure prefix every renderer writes on an AI call failure is "AI provider error"', () => {
    const renderers = [
      'website/app/lib/nuclear-diagnoser.js', 'lib/nuclear-diagnoser.js', 'packages/mcp-server/nuclear-diagnoser.js',
      'website/app/lib/cross-finding-correlator.js', 'website/app/lib/executive-summary.js',
      'website/app/lib/architecture-annotator.js', 'website/app/lib/pair-review.js', 'website/app/lib/test-generator.js',
    ];
    for (const rel of renderers) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /reason: `AI provider error: \$\{message\}`|loggedFailure\([^)]*'AI provider error'\)/, `${rel} must keep the neutral failure prefix`);
      assert.doesNotMatch(src, /Claude API error/, `${rel} must not reintroduce the vendor-named prefix`);
    }
  });
});

// ---------------------------------------------------------------------------
// Registry and listing metadata. The MCP registry, npm and the VS Code
// Marketplace render these fields as the listing. The root package.json is
// scanned by field (not whole file): its `keywords` are a discovery decision.
// ---------------------------------------------------------------------------
describe('registry and package descriptions are vendor-neutral', () => {
  const METADATA = [
    { rel: 'package.json', fields: ['description'] },
    { rel: 'server.json', fields: ['description'] },
    { rel: 'packages/mcp-server/server.json', fields: ['description'] },
    { rel: 'packages/mcp-server/package.json', fields: ['description'] },
    { rel: 'packages/mcp-remote/package.json', fields: ['description'] },
    { rel: 'vscode-extension/package.json', fields: ['description', 'displayName'] },
  ];
  const strings = ({ rel, fields }) => {
    const json = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    return fields.map((f) => json[f]).filter((v) => typeof v === 'string').map((v) => ({ rel, v }));
  };

  it('every listing description names no vendor or model', () => {
    const all = METADATA.flatMap(strings);
    assert.ok(all.length >= 7, `anti-vacuity: expected the listing strings, got ${all.length}`);
    const bad = all.filter(({ rel, v }) => FORBIDDEN.test(neutralise(rel, v))).map(({ rel, v }) => `${rel}: ${v.slice(0, 100)}`);
    assert.deepStrictEqual(bad, []);
  });

  it('every nested server.json description (the env-var rows) is neutral too', () => {
    const bad = [];
    for (const rel of ['server.json', 'packages/mcp-server/server.json']) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const m of text.matchAll(/"description":\s*"((?:[^"\\]|\\.)*)"/g)) {
        if (FORBIDDEN.test(neutralise(rel, m[1]))) bad.push(`${rel}: ${m[1].slice(0, 100)}`);
      }
    }
    assert.deepStrictEqual(bad, []);
  });

  it('POSITIVE CONTROL: the strings that leaked are flagged', () => {
    for (const c of ['Give Claude eyes (screenshot live pages)', 'Iterative Claude fix loop', 'Claude API key — enables fix_issue']) {
      assert.match(neutralise('packages/mcp-server/server.json', c), FORBIDDEN, c);
    }
  });
});

// ---------------------------------------------------------------------------
// What the CLI PRINTS (adoption audit 2026-11): the source scan above sees the
// template, not the output. `--help` and `--doctor` are rendered text a
// customer reads, so check the rendered text under the same rule.
// ---------------------------------------------------------------------------
describe('rendered CLI output is vendor-neutral', () => {
  const { spawnSync } = require('node:child_process');
  const bin = path.join(ROOT, 'bin', 'gatetest.js');
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], {
    env: { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1', TMPDIR: process.env.TMPDIR },
    encoding: 'utf8',
    cwd: ROOT,
  }).stdout;
  const offenders = (rel, text) => text.split('\n')
    .filter((l) => FORBIDDEN.test(neutralise(rel, l)));

  it('--help names no vendor or model beyond the allowlisted --model values and env vars', () => {
    const help = run('--help');
    assert.ok(help.includes('--model <name>'), 'anti-vacuity: the help rendered');
    assert.deepStrictEqual(offenders('bin/gatetest.js', help), []);
  });

  it('--doctor hints name no vendor beyond the key variable and its acquisition URL', () => {
    const out = run('--doctor', '--doctor-quick');
    assert.ok(out.includes('GATETEST DOCTOR'), 'anti-vacuity: the doctor rendered');
    // The echoed project root depends on where the checkout lives: hint lines only.
    const hints = out.split('\n').filter((l) => !/Project root:/.test(l)).join('\n');
    assert.deepStrictEqual(offenders('src/core/doctor.js', hints), []);
  });

  it('POSITIVE CONTROL: the rendered-output check flags a leaked model id', () => {
    assert.strictEqual(offenders('bin/gatetest.js', 'Default AI model: claude-sonnet-5').length, 1);
  });
});
