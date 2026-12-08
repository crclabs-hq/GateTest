'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DEFAULT_FALLBACK_COLOR,
  serializeJavascript,
  sanitizeColor,
} = require('../src/core/template-escape');
const { HtmlReporter } = require('../src/reporters/html-reporter');
const { renderDashboardHtml } = require('../src/core/sovereign-console');
const { renderPortalIndexHtml } = require('../src/core/sovereign-portal');
const { buildDigestEmailHtml } = require('../website/app/lib/digest-mailer');
const {
  analyzeDesignTemplateInjection,
  RULE_ID,
} = require('../src/core/design-template-injection');

const ROOT = path.resolve(__dirname, '..');

function makeHtmlSummary(overrides = {}) {
  return {
    timestamp: '2026-12-08T00:00:00.000Z',
    gateStatus: 'BLOCKED',
    modules: { total: 2, passed: 1 },
    checks: { total: 4, passed: 3, failed: 1, infoFindings: 0 },
    duration: 420,
    results: [
      {
        module: 'security',
        status: 'failed',
        passedChecks: 1,
        totalChecks: 2,
        failedChecks: 1,
        duration: 120,
        checks: [
          { passed: false, name: 'xss-check', file: 'app.js', line: 12, suggestion: 'Escape output' },
        ],
      },
    ],
    ...overrides,
  };
}

describe('GT-F.147 Control Pair 1: serializeJavascript + HtmlReporter XSS hardening', () => {
  it('blocks </script>-breakout XSS in HtmlReporter while preserving valid category & chart colors', () => {
    const payload = '</script><script>alert(1)</script><!--';
    const reporter = Object.create(HtmlReporter.prototype);
    const history = [
      { timestamp: '2026-12-07T00:00:00.000Z', checksFailed: 0, checksPassed: 4 },
      { timestamp: '2026-12-08T00:00:00.000Z', checksFailed: 1, checksPassed: 3 },
    ];
    const html = reporter._generateHtml(makeHtmlSummary({ timestamp: payload }), history);

    const closingScriptCount = (html.match(/<\/script>/gi) || []).length;
    assert.equal(closingScriptCount, 1, 'emitted HTML must contain exactly one closing </script> tag');
    assert.ok(!html.includes('</script><script>'), 'must not contain raw </script><script> breakout');
    assert.ok(html.includes('\\u003c/script\\u003e'), 'must emit \\u003c/script\\u003e inside script block');
    assert.ok(html.includes('style="border-color:#ef4444"'), 'must preserve valid hex category color');
    assert.ok(html.includes('background:var(--green)'), 'must preserve valid CSS variable chart color');
    assert.equal(
      sanitizeColor('red; background:url(javascript:alert(1))'),
      DEFAULT_FALLBACK_COLOR,
      'malicious cat.color value must fail closed to safe fallback',
    );
  });

  it('escapes <, >, &, U+2028, U+2029 and fails closed on non-JSON inputs without throwing', () => {
    const dangerous = '</script>&\u2028\u2029<!--';
    const out = serializeJavascript(dangerous);
    assert.equal(out, '"\\u003c/script\\u003e\\u0026\\u2028\\u2029\\u003c!--"');
    assert.equal(JSON.parse(out), dangerous);

    const circular = {};
    circular.self = circular;
    assert.equal(serializeJavascript(circular), 'null');
    assert.equal(serializeJavascript(undefined), 'null');
    assert.equal(serializeJavascript(Symbol('x')), 'null');
    assert.equal(serializeJavascript(42n), '"42"');
    assert.equal(serializeJavascript({ toJSON() { throw new Error('boom'); } }), 'null');
  });
});

describe('GT-F.147 Control Pair 2: sanitizeColor strict CSS allowlist', () => {
  it('accepts valid hex, var(--...), numeric rgb/rgba/hsl/hsla, and safe keywords', () => {
    const valid = [
      '#f0a',
      '#f0a8',
      '#ef4444',
      '#ef444480',
      'var(--accent)',
      'var(--green)',
      'rgb(10, 20, 30)',
      'rgba(10, 20, 30, 0.5)',
      'hsl(120, 50%, 40%)',
      'hsla(120 50% 40% / 50%)',
      'transparent',
      'currentColor',
      'inherit',
    ];
    for (const color of valid) {
      assert.equal(sanitizeColor(color), color, `expected valid color to pass: ${color}`);
    }
  });

  it('rejects CSS/HTML injection payloads, non-strings, and malicious fallbacks', () => {
    const malicious = [
      'red; background:url(javascript:alert(1))',
      'url(https://example.invalid/x.svg)',
      'expression(alert(1))',
      '#ef4444" onclick="alert(1)',
      '#ef4444</style><script>alert(1)</script>',
      '#ef4444\nbody{display:none}',
      'var(--ok);color:red',
      'rgb(10, 20, 30);width:0',
      'rgb(10, 20, 30 /* evil */)',
      '',
      null,
      undefined,
      123,
      { color: '#ef4444' },
    ];
    for (const bad of malicious) {
      assert.equal(sanitizeColor(bad), DEFAULT_FALLBACK_COLOR, `expected invalid input to fail closed: ${String(bad)}`);
    }
    assert.equal(sanitizeColor('bad', '#22c55e'), '#22c55e');
    assert.equal(sanitizeColor('bad', 'red; background:url(x)'), DEFAULT_FALLBACK_COLOR);
  });

  it('preserves valid colors across hardened first-party console, portal, and digest reporters', () => {
    const dashHtml = renderDashboardHtml({
      evidenceDir: '/tmp/ev',
      verdict: 'PASSED',
      timestamp: '2026-12-08T00:00:00Z',
      attestation: { status: 'VERIFIED', reason: 'ok' },
      sbom: { status: 'PRESENT', componentCount: 1, specVersion: '1.6' },
      aibom: { status: 'PRESENT', componentCount: 0, specVersion: '1.6' },
      invariants: { status: 'PRESENT', verifiedRules: 1, findingCount: 0 },
      findings: [],
      refusedFiles: [],
    });
    assert.ok(dashHtml.includes('border:1px solid #22c55e;color:#22c55e'));
    assert.ok(dashHtml.includes('style="color:#22c55e"'));

    const portalHtml = renderPortalIndexHtml({
      title: 'Portal',
      verdict: 'BLOCKED',
      summary: { totalRepos: 1, blocked: 1 },
      repos: [{
        slug: 'app', verdict: 'BLOCKED', digestSha256: 'a'.repeat(64),
        attestationStatus: 'INVALID', sbomCount: 1, aibomCount: 0,
        craStatus: 'OK', aiActStatus: 'OK', fleetStatus: 'OK', findingCount: 2,
      }],
      notChecked: [],
    });
    assert.ok(portalHtml.includes('border-color:#ef4444;color:#ef4444'));

    const emailHtml = buildDigestEmailHtml({
      repoLabel: 'acme/app', trend: 'improving', netDelta: -2, scansInWindow: 3,
      grade: 'A', score: 96, completeness: { state: 'complete' },
    });
    assert.ok(emailHtml.includes('border:1px solid #22c55e40;'));
    assert.ok(emailHtml.includes('color:#22c55e;'));
  });
});

describe('GT-F.147 Control Pair 3: AST dogfood clean on hardened files + catches unhardened fixture', () => {
  const HARDENED_FILES = [
    'src/core/template-escape.js',
    'src/reporters/html-reporter.js',
    'src/core/board-audit-brief.js',
    'src/core/sovereign-console.js',
    'src/core/sovereign-portal.js',
    'website/app/lib/digest-mailer.js',
  ];

  it('reports 0 findings (checked: true, unparsed: false) across all 6 hardened first-party files', () => {
    for (const rel of HARDENED_FILES) {
      const abs = path.join(ROOT, rel);
      const res = analyzeDesignTemplateInjection(fs.readFileSync(abs, 'utf8'), { filePath: abs });
      assert.equal(res.checked, true, `${rel} must be parsed and checked`);
      assert.equal(res.unparsed, false, `${rel} must not be unparsed`);
      assert.equal(res.status, 'clean', `${rel} must be clean, got: ${JSON.stringify(res.findings)}`);
      assert.equal(res.findings.length, 0, `${rel} must have 0 GT-F.147 findings`);
    }
  });

  it('still flags unhardened JSON.stringify in <script> and raw CSS style interpolation (negative control)', () => {
    const unhardenedScript = 'function render(req) { return `<script>const x = ${JSON.stringify(req.body.ts)};</script>`; }';
    const scriptRes = analyzeDesignTemplateInjection(unhardenedScript, { filePath: 'negative-control.js' });
    assert.equal(scriptRes.checked, true);
    assert.equal(scriptRes.unparsed, false);
    assert.equal(scriptRes.status, 'found');
    assert.ok(scriptRes.findings.some((f) => f.ruleId === RULE_ID && f.context === 'html-script-block'));

    const unhardenedStyle = 'function render(req) { return `<div style="color:${req.query.color}">ok</div>`; }';
    const styleRes = analyzeDesignTemplateInjection(unhardenedStyle, { filePath: 'negative-control-css.js' });
    assert.equal(styleRes.checked, true);
    assert.equal(styleRes.unparsed, false);
    assert.equal(styleRes.status, 'found');
    assert.ok(styleRes.findings.some((f) => f.ruleId === RULE_ID && f.context === 'html-inline-style'));
  });
});
