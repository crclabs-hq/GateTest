'use strict';

/**
 * Public pages agree with the product and with each other.
 *
 * A customer walk (2026-11-22) found one product described several ways. Each
 * block below pins one contradiction to its one source of truth, with a control
 * that shows the old shape fires and the real one stays quiet (Doctrine 3):
 *   1  Quick: the free suite, the $29 tier and the CLI suite are three numbers, each named
 *   2  storage: neither free path stores the result; the pages say what the code does
 *   3  No-Slop is key-gated (ADR-011), not "no paywall"
 *   4  /developers: subscription count, dated evidence, auto-fix tiers, one version
 *   5  badge: one embed (.svg, one link target), whole-pixel widths, what produces a grade
 *   6  /docs/api example sizes come from the generated Full suite
 *   7  the host is Merjax in every customer string; /connect/gluecron redirects
 *   8  vendor-neutral: rendered module ids, prose env-var names (why the old guard missed them)
 *   9  one sentence for "not on sale"
 *  11  /testing states a measured cadence, never a typed schedule
 *  13  a fallback self-scan never reads PASSED
 *  14  home "Not checked" tile agrees with its sentence
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const facts = require('../website/app/lib/public-facts.js');
const { TIERS } = require('../website/app/lib/checkout-tiers.ts');
const stats = require('../website/app/data/site-stats.json');
const { FORBIDDEN } = require('./helpers/vendor-names');

function loadTs(rel) {
  const ts = require(path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js'));
  const file = path.join(APP, rel);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: file,
  });
  const mod = new Module(file, module);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(outputText, file);
  return mod.exports;
}

describe('1 Quick: three named numbers, never equated', () => {
  it('the playground states the free suite, the Quick tier and the CLI suite from generated facts', () => {
    const src = read('playground/page.tsx');
    for (const name of ['FREE_SCAN_MODULES', 'QUICK_TIER_MODULES', 'CLI_QUICK_SUITE_MODULES']) assert.match(src, new RegExp(`\\$\\{${name}\\}`), name);
    assert.doesNotMatch(src, /same checks a paid Quick Scan does/);
  });
  it('control: hosted Quick/Free modules all run hosted, while the CLI quick suite stays distinct', () => {
    assert.notEqual(facts.CLI_QUICK_SUITE_MODULES, facts.QUICK_TIER_MODULES);
    assert.equal(facts.FREE_SCAN_MODULES, facts.QUICK_TIER_MODULES);
    assert.equal(facts.FREE_SCAN_MODULES, stats.hosted.free);
  });
  it('/mcp calls the local scan a suite on your machine, not the hosted Quick tier', () => {
    assert.match(read('mcp/tools-data.ts'), /quick suite on your machine \(not the hosted Quick Scan tier\)/);
  });
});

describe('2 storage: what each free path does with the result', () => {
  const routes = ['api/playground/scan/route.ts', 'api/playground/scan/stream/route.ts', 'api/playground/share/route.ts'];
  it('no free route writes the result to a database', () => {
    for (const r of routes) assert.doesNotMatch(read(r), /getDb\s*\(|INSERT INTO|sql`/, r);
  });
  it('the preview (enqueue-and-poll, GT-F.116) writes only the queue row the door makes, never SQL of its own; the page says so', () => {
    const route = read('api/scan/preview/route.ts');
    assert.doesNotMatch(route, /INSERT INTO|sql`/);
    assert.match(route, /handleScanRequestPost\(/, 'the one write is the door');
    assert.doesNotMatch(read('scan/preview/page.tsx'), /not stored on our side/, 'the old no-store claim is false on the queue path; the playground still makes it');
  });
  it('control: the account-scan route that does store is detected by the same pattern', () => {
    assert.match(read('badge/[owner]/[repo]/route.ts'), /getDb\s*\(/);
  });
  it('the playground says the link carries the result and expires, not that it is kept; the preview says it is held only in a short-lived queue record', () => {
    const play = read('playground/page.tsx');
    assert.doesNotMatch(play, /Kept for \$\{SHARE_RETENTION\}/);
    assert.match(play, /We do not store the scan on our side/);
    assert.match(read('scan/preview/page.tsx'), /short-lived queue record/);
    assert.doesNotMatch(read('scan/preview/page.tsx'), /Never stored/);
  });
});

describe('3 No-Slop is a licensed module', () => {
  const { entitlementForModule } = require('../website/app/lib/module-suites.js');
  it('the engine registry gives noSlop the no-slop entitlement and an ordinary module none', () => {
    assert.equal(entitlementForModule('noSlop'), 'no-slop');
    assert.equal(entitlementForModule('syntax'), null);
  });
  it('the module page renders the key-gated bullet for an entitled module and keeps "Free CLI" for the rest', () => {
    const src = read('modules/[slug]/page.tsx');
    assert.match(src, /avail\.kind === "licensed" \?/);
    assert.match(src, /CLI with a key\./);
    assert.match(src, /Without a key it reports/);
    assert.match(src, /Free CLI\./);
  });
});

describe('4 /developers', () => {
  const src = read('developers/page.tsx');
  it('counts every subscription /pricing lists (recurring tiers plus the No-Slop Gate)', () => {
    assert.equal(facts.SUBSCRIPTION_PLAN_COUNT, Object.values(TIERS).filter((t) => t.recurring).length + 1);
    assert.match(src, /SUBSCRIPTION_PLAN_COUNT/);
    assert.doesNotMatch(src, /SUBSCRIPTION_TIER_COUNT/);
  });
  it('does not promise an auto-fix PR on every failure; it names the tiers', () => {
    assert.doesNotMatch(src, /Auto-fix PR on every failure/);
    assert.match(src, /TIERS\.scan_fix\.name/);
  });
  it('the demo is a verbatim captured run, not typed lines (its version is the captured one)', () => {
    assert.match(src, /developers-sample-run\.json/);
    assert.match(src, /sampleRun\.lines\.map/);
    assert.doesNotMatch(src, /GateTest v\$\{/);
  });
  it('the green count stays a dated measurement', () => {
    const tiles = read('components/site/StatTiles.tsx');
    assert.match(tiles, /last measured/);
    assert.match(tiles, /greenMeasuredAt/);
  });
});

describe('5 badge', () => {
  const embed = require('../website/app/lib/badge-embed.js');
  it('markdown, HTML and rst name the same image (.svg) and the same link target', () => {
    const target = embed.badgeLinkTarget('o/r');
    for (const s of [embed.badgeMarkdown('o/r'), embed.badgeHtml('o/r'), embed.badgeRst('o/r')]) {
      assert.ok(s.includes('/badge/o/r.svg'), s);
      assert.ok(s.includes(target), s);
    }
    assert.match(target, /\/score\/o\/r\?ref=badge$/);
  });
  it('the page and the playground use the one embed, and neither types a link target', () => {
    assert.match(read('badge/page.tsx'), /lib\/badge-embed/);
    assert.match(read('playground/page.tsx'), /badgeMarkdown\(/);
    assert.match(read('scan/preview/PreviewResults.tsx'), /badgeEmbedMarkdown\(repoSlug\)/);
    assert.doesNotMatch(read('playground/page.tsx'), /withRef\(SITE_URL, "badge"\)/);
  });
  it('says what produces a grade and does not call the path-based endpoint a "repo" parameter', () => {
    const src = read('badge/page.tsx');
    assert.doesNotMatch(src, /once a paid scan is on record/);
    assert.match(src, /The free scan never produces a grade/);
    assert.doesNotMatch(src, />repo<\/td>/);
  });
  it('rendered badge widths are whole pixels (control: the raw float is not)', () => {
    assert.ok(String(30.2 * 6 + 14.3).includes('.'));
    const { renderBadge } = loadTs('lib/badge-svg.ts');
    const svg = renderBadge([{ text: 'GateTest', bg: '#555' }, { text: 'needs account scan', bg: '#999' }, { text: 'flake not measured', bg: '#999' }], 'label');
    const w = svg.match(/<svg[^>]* width="([^"]+)"/)[1];
    assert.match(w, /^\d+$/);
    assert.doesNotMatch(svg, /width="\d+\.\d{3,}"/);
  });
});

describe('6 /docs/api sizes', () => {
  it('the partial-run example is built from the generated Full suite, not 61 of 89', () => {
    const src = read('docs/api/page.tsx');
    assert.doesNotMatch(src, /61 of 89|"ran": 61|"intended": 89/);
    assert.match(src, /HOSTED_FULL_SCAN_MODULES - EXAMPLE_DEFERRED/);
    assert.match(read('mcp/tools-data.ts'), /FULL_SUITE_MODULES = SUITES\.full/);
    assert.match(read('mcp/tools-data.ts'), /const SUITES = siteStats\.suites/);
  });
});

describe('7 the host is Merjax in customer text', () => {
  const providers = require('../website/app/lib/sign-in-providers.js');
  it('no sign-in label, note or error names the old host', () => {
    const strings = [
      ...providers.signInProviders({ available: { github: true, google: true, gitlab: true, gluecron: true } }).map((e) => `${e.label} ${e.note || ''}`),
      ...providers.signInProviders({ available: { github: true, google: true, gitlab: true } }).map((e) => `${e.label} ${e.note || ''}`),
      ...Object.values(providers.ERROR_COPY),
    ];
    assert.ok(strings.some((s) => /Merjax/.test(s)), 'control: the host is named');
    assert.deepEqual(strings.filter((s) => /gluecron/i.test(s)), []);
  });
  it('the door lives at /connect/merjax and the old path redirects permanently', () => {
    const door = read('lib/gluecron-door.ts');
    assert.match(door, /GLUECRON_DOOR_PATH = "\/connect\/merjax"/);
    assert.ok(fs.existsSync(path.join(APP, 'connect/merjax/page.tsx')));
    const legacy = read('connect/gluecron/page.tsx');
    assert.match(legacy, /permanentRedirect\(GLUECRON_DOOR_PATH\)/);
    assert.doesNotMatch(door, /Cannot see: everything/);
  });
});

describe('8 vendor-neutral: where the old guard could not see', () => {
  const { publicModuleName, publicRuleId } = require('../website/app/lib/module-label.js');
  it('control: a raw vendor-named module id fires the matcher; the public name and rule id do not', () => {
    assert.match('claudeCompliance', /claude/i);
    assert.doesNotMatch(publicModuleName('claudeCompliance'), FORBIDDEN);
    assert.equal(publicModuleName('syntax'), 'syntax');
    assert.doesNotMatch(publicRuleId('claudeCompliance:mock-data'), FORBIDDEN);
    assert.equal(publicRuleId('secrets:aws-key'), 'secrets:aws-key');
    // the kebab spelling is what check names carry, and what /noise printed
    assert.match('claude-compliance:mock-data', /claude/i);
    assert.equal(publicRuleId('claude-compliance:mock-data'), 'ai-output-compliance:mock-data');
    assert.equal(publicRuleId('claude-compliance'), 'ai-output-compliance');
    assert.doesNotMatch(publicRuleId('claude-compliance:any-density'), FORBIDDEN);
  });
  it('every component that prints a catalogue module id passes it through publicModuleName / publicRuleId', () => {
    // The old guard strips identifiers (a module id is "not prose") and so cannot see an id
    // that is rendered from data. These are the places that render one.
    const render = {
      'components/howitworks/ModuleGrid.tsx': /publicModuleName\(mod\.name\)/,
      'playground/_components/ScanProgress.tsx': /(?:publicModuleName|moduleLabel)\(row\.name\)/,
      'playground/page.tsx': /(?:publicModuleName|moduleLabel)\(mod\.name\)/,
      'noise/page.tsx': /publicRuleId\(r\.id\)/,
      'scan/preview/PreviewResults.tsx': /(?:publicModuleName|moduleLabel)\(m\.module\)/,
      // live results carry engine ids too
      'scan/status/ScanStatusPanels.tsx': /(?:MODULE_LABELS\[mod\.name\] \|\| publicModuleName|moduleLabel)\(mod\.name\)/,
      'components/LiveScanTerminal.tsx': /publicModuleName\(mod\.name as string\)/,
    };
    for (const [rel, re] of Object.entries(render)) assert.match(read(rel), re, rel);
  });
  it('no page that renders the module catalogue prints a raw module id from a loop variable', () => {
    // Live scan results (scan/status, LiveScanTerminal) carry engine ids too: listed for the owner of those files.
    const SKIP = /^(api|admin|legal|trust|lib|dashboard|account)[\\/]/;
    const RAW = /\{\s*(?:mod|row|module)\.name\s*\}/;
    const offenders = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(path.join(APP, dir), { withFileTypes: true })) {
        const rel = path.join(dir, e.name);
        if (e.isDirectory()) { if (!SKIP.test(`${rel}/`)) walk(rel); continue; }
        if (!/\.tsx$/.test(e.name) || SKIP.test(rel)) continue;
        const src = read(rel);
        if (/modules-data|ModuleGrid/.test(src) && RAW.test(src) && !/publicModuleName/.test(src)) offenders.push(rel);
      }
    };
    walk('');
    assert.ok(RAW.test('<b>{mod.name}</b>'), 'control: the shape is detected');
    assert.deepEqual(offenders, []);
  });
  it('an AI-provider environment variable name appears only inside code, never in prose', () => {
    // GLOBAL_ALLOW admits the bare name anywhere on a website page; a sentence
    // ("AI fixes run on YOUR ANTHROPIC_API_KEY") passed. Code shapes stay allowed.
    const IN_CODE = /<code|`|ANTHROPIC_API_KEY:\s|"skipped"/;
    const SKIP = /^(api|admin|legal|trust|lib)[\\/]/;
    const hits = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(path.join(APP, dir), { withFileTypes: true })) {
        const rel = path.join(dir, e.name);
        if (e.isDirectory()) { walk(rel); continue; }
        if (!/\.(tsx?|js)$/.test(e.name) || SKIP.test(rel)) continue;
        read(rel).split('\n').forEach((l, i) => {
          if (/^\s*(\/\/|\*|\/\*)/.test(l)) return;
          if (/ANTHROPIC_API_KEY/.test(l) && !IN_CODE.test(l)) hits.push(`${rel}:${i + 1}: ${l.trim().slice(0, 110)}`);
        });
      }
    };
    walk('');
    assert.ok(!IN_CODE.test('AI fixes run on YOUR ANTHROPIC_API_KEY — calls go straight'), 'control: prose is caught');
    assert.ok(IN_CODE.test('<code className="text-foreground">ANTHROPIC_API_KEY</code>'), 'control: code is allowed');
    assert.deepEqual(hits, []);
  });
});

describe('9 one sentence for "not on sale"', () => {
  const sp = require('../website/app/lib/sales-pause.js');
  it('the banner line, the checkout message and the status headline all start from the one lead', () => {
    assert.ok(sp.SALES_PAUSED_LINE.startsWith(sp.SALES_PAUSED_LEAD));
    assert.ok(sp.SALES_PAUSED_MESSAGE.startsWith(sp.SALES_PAUSED_LEAD));
    assert.doesNotMatch(`${sp.SALES_PAUSED_LINE} ${sp.SALES_PAUSED_MESSAGE}`, /paused/i);
  });
  it('the status headline uses the lead (control: the old wording is gone)', () => {
    const src = read('lib/public-status.js');
    assert.match(src, /SALES_PAUSED_LEAD/);
    assert.doesNotMatch(src, /Paid scans are paused/);
  });
});

describe('11 /testing cadence is measured, never typed', () => {
  // The measured cadence has one home, website/app/testing/arena-state.ts
  // (tests/testing-arena-state.test.js drives it); this pins the page to it.
  const A = loadTs('testing/arena-state.ts');
  it('the cadence sentence comes from observed gaps only', () => {
    assert.equal(A.cadenceSentence(null), null, 'control: nothing observed, nothing claimed');
    assert.match(A.cadenceSentence(2 * 3600_000), /about every 2 hr/);
  });
  it('the page no longer says "Every 2 hours" or "every 2 hours at :17"', () => {
    assert.doesNotMatch(read('testing/page.tsx'), /[Ee]very 2 hours/);
  });
  it('/fixes says why it is empty', () => {
    assert.match(read('fixes/page.tsx'), /Paid scans are not on sale yet/);
  });
});

describe('13 a fallback self-scan never reads PASSED', () => {
  const { fallbackPayload, NOT_CHECKED } = require('../website/app/lib/self-scan-fallback-payload.js');
  const fb = JSON.parse(fs.readFileSync(path.join(APP, 'data/self-scan-fallback.json'), 'utf8'));
  it('serves NOT_CHECKED with the age; the measured pass is kept under lastMeasured', () => {
    assert.equal(fb.gateStatus, 'PASSED', 'control: the committed result is a PASSED');
    const p = fallbackPayload(fb, Date.parse(fb.scannedAt) + 69 * 86400_000);
    assert.equal(p.gateStatus, NOT_CHECKED);
    assert.equal(p.source, 'fallback');
    assert.equal(p.ageMinutes, 69 * 1440);
    assert.match(p.message, /69 days old and is not a current pass/);
    assert.equal(p.lastMeasured.gateStatus, 'PASSED');
    assert.notEqual(p.status, 'ok');
  });
  it('the route serves it through the helper', () => {
    assert.match(read('api/internal/self-scan-status/route.ts'), /fallbackPayload\(fb, Date\.now\(\)/);
  });
  it('/api/stats/public: an unreadable table is not zeros', () => {
    const src = read('api/stats/public/route.ts');
    assert.match(src, /scans_completed: null/);
    assert.match(src, /stats_state: "not_checked"/);
    assert.doesNotMatch(src, /scans_completed: 0/);
  });
});

describe('14 home "Not checked" agrees with its sentence', () => {
  it('a zero tile says all checks ran and the deferred check is named separately', () => {
    const src = read('components/home/HomeHeld.tsx');
    assert.match(src, /s\.notChecked === 0/);
    assert.match(src, /so none is not checked/);
    assert.match(src, /lists it as deferred, never as a pass/);
    assert.doesNotMatch(src, /leaves the \{NOT_CHECKED\.module\} check out; the report names it/);
  });
});

describe('C status API row names what is not configured, by function', () => {
  const { summarisePublicStatus } = require('../website/app/lib/public-status.js');
  const catalogue = require('../website/app/lib/env-catalogue.js');
  const src = read('lib/public-status.js');
  it('every important setting carries a plain function in the env catalogue (the one definition); no second map exists', () => {
    assert.deepEqual(catalogue.IMPORTANT.filter((v) => !v.function).map((v) => v.name), []);
    assert.doesNotMatch(src, /FUNCTION_OF/);
    assert.equal(catalogue.functionOf('CRON_SECRET'), 'scheduled jobs');
    assert.equal(catalogue.functionOf('NOT_A_SETTING'), null);
  });
  it('no function label is a variable name or a vendor, and "optional" is gone', () => {
    const labels = catalogue.IMPORTANT.map((v) => v.function);
    assert.ok(labels.length > 10);
    for (const l of labels) { assert.doesNotMatch(l, FORBIDDEN); assert.doesNotMatch(l, /[A-Z]_[A-Z]/); }
    assert.doesNotMatch(src, /optional integration/);
  });
  it('control: an entry with no function reads "another integration"', () => {
    const r = { ready: true, missing_required: [], missing_important: [{ name: 'X_Y' }], invalid_placeholders: [] };
    const base = { readiness: r, build: { version: '1', commit: 'a' }, queue: {}, webhooks: { configured: true, lastDeliveryAt: new Date().toISOString() }, payments: { mode: 'live', webhookConfigured: true, production: true, salesPaused: true }, mcp: { ok: true } };
    const row = summarisePublicStatus(base).components.find((c) => c.name === 'API');
    assert.match(row.detail, /another integration/);
  });
});

describe('B no public page presents the account-scan count as "scans run"', () => {
  it('nothing under website/app outside the API reads scans_completed', () => {
    const hits = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(path.join(APP, dir), { withFileTypes: true })) {
        const rel = path.join(dir, e.name);
        if (e.isDirectory()) { if (!/^(api|admin)$/.test(rel.split(path.sep)[0])) walk(rel); continue; }
        if (/\.(tsx?|js)$/.test(e.name) && /scans_completed/.test(read(rel))) hits.push(rel);
      }
    };
    walk('');
    assert.deepEqual(hits, []);
    assert.match(read('api/stats/public/route.ts'), /counts_basis: COUNTS_BASIS/);
  });
});
