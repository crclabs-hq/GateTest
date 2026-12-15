'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const mod = require('../scripts/ops/verify-live-flip-readiness');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'ops', 'verify-live-flip-readiness.js');
const SYNTHETIC_LIVE_KEY = ['sk', 'live', 'fixture9876543210abcdef'].join('_');
const SYNTHETIC_TEST_KEY = ['sk', 'test', 'fixture9876543210abcdef'].join('_');

const tmpDirs = [];
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

function makeFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-live-flip-'));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function buildReadyRepoFiles() {
  return {
    'package.json': JSON.stringify({
      name: '@gatetest/cli',
      version: '2.0.0',
      license: 'SEE LICENSE IN LICENSE',
      files: ['bin/', 'dist/', 'LICENSE', 'README.md'],
      scripts: { 'build:dist': 'node scripts/build-dist.js' },
    }, null, 2),
    'LICENSE': 'Proprietary License\n\nCopyright (c) 2026 GateTest Limited. All rights reserved.\nThis software is NOT open source.\n',
    'scripts/release/npm-release.js': "'use strict';\nmodule.exports = {};\n",
    'dist/index.js': "'use strict';\nmodule.exports = { ready: true };\n",
    'website/app/legal/_facts.js': [
      "const LEGAL_ENTITY = 'GateTest Limited';",
      "const POSTAL_ADDRESS = 'Level 4, 100 Queen Street, Auckland 1010, New Zealand';",
      "const NZBN = '9429051234567';",
      'module.exports = { LEGAL_ENTITY, POSTAL_ADDRESS, NZBN };',
    ].join('\n'),
    'website/app/legal/terms/terms-content.ts': 'import * as F from "../_facts";\nexport const header = `${F.LEGAL_ENTITY} (NZBN ${F.NZBN})`;\n',
    'website/app/legal/privacy/privacy-content.ts': 'import * as F from "../_facts";\nexport const header = `${F.LEGAL_ENTITY} (NZBN ${F.NZBN})`;\n',
    'website/app/legal/dpa/dpa-content.ts': 'import * as F from "../_facts";\nexport const header = `${F.LEGAL_ENTITY} (NZBN ${F.NZBN})`;\n',
    'website/app/lib/no-slop-gate-product.js': 'const NO_SLOP_GATE_USD_PER_MONTH = 49;\nmodule.exports = { NO_SLOP_GATE_USD_PER_MONTH };\n',
    'website/app/lib/product-catalog.ts': [
      'export const STRIPE_TAX_CODE = "txcd_10103001";',
      'export const AUDITS = [',
      '  { id: "quick", name: "Quick Scan", kind: "audit", priceCents: 4900, interval: null, sale: "checkout", stripePriceIds: { test: "price_1TestQuick00001", live: "price_1LiveQuick998877" } },',
      '];',
      'export const ADDONS = [',
      '  { id: "no-slop-gate", name: "No-Slop Gate", kind: "addon-subscription", priceCents: noSlopProduct.NO_SLOP_GATE_USD_PER_MONTH * 100, interval: "month", sale: "checkout", stripePriceIds: { live: "price_1LiveNoSlop665544" } },',
      '];',
      'export const ORG_PLANS = [',
      '  { id: "starter", name: "Starter", kind: "org-subscription", priceCents: 14900, interval: "month", sale: "waitlist" },',
      '];',
    ].join('\n'),
  };
}

function createStripeMock(overrides = {}) {
  const calls = [];
  const httpGet = async (url, opts) => {
    calls.push({ url, hasAuth: Boolean(opts && opts.headers && opts.headers.Authorization) });
    if (overrides.onUrl) {
      const custom = overrides.onUrl(url, opts);
      if (custom) return custom;
    }
    if (url.endsWith('/v1/account')) {
      return {
        status: 200,
        body: JSON.stringify(overrides.account || {
          id: 'acct_1LiveGateTest',
          charges_enabled: true,
          business_profile: { url: 'https://gatetest.io', terms_of_service_url: 'https://gatetest.io/legal/terms' },
        }),
      };
    }
    if (url.includes('/v1/prices/price_1LiveQuick998877')) {
      return {
        status: 200,
        body: JSON.stringify(overrides.quickPrice || {
          id: 'price_1LiveQuick998877',
          active: true,
          livemode: true,
          unit_amount: 4900,
          currency: 'usd',
          tax_behavior: 'exclusive',
          recurring: null,
          product: { id: 'prod_quick', tax_code: 'txcd_10103001' },
        }),
      };
    }
    if (url.includes('/v1/prices/price_1LiveNoSlop665544')) {
      return {
        status: 200,
        body: JSON.stringify(overrides.noSlopPrice || {
          id: 'price_1LiveNoSlop665544',
          active: true,
          livemode: true,
          unit_amount: 4900,
          currency: 'usd',
          tax_behavior: 'exclusive',
          recurring: { interval: 'month' },
          product: { id: 'prod_noslop', tax_code: 'txcd_10103001' },
        }),
      };
    }
    if (url.includes('/v1/webhook_endpoints')) {
      return {
        status: 200,
        body: JSON.stringify(overrides.webhooks || {
          data: [{
            id: 'we_1LiveWebhook',
            url: 'https://gatetest.io/api/stripe-webhook',
            status: 'enabled',
            livemode: true,
            enabled_events: [
              'checkout.session.completed',
              'customer.subscription.updated',
              'customer.subscription.deleted',
            ],
          }],
        }),
      };
    }
    return { status: 404, body: JSON.stringify({ error: { message: `Not found: ${url}` } }) };
  };
  return { httpGet, calls };
}

async function withLocalServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try { return await fn(baseUrl); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

describe('Check 1 — legal-entity (control pairs)', () => {
  it('passes when incorporated entity, registered postal address, and 13-digit NZBN are present', () => {
    const dir = makeFixture(buildReadyRepoFiles());
    const res = mod.checkLegalEntity(dir);
    assert.equal(res.status, mod.STATUS.PASSED);
    assert.equal(res.details.legalEntity, 'GateTest Limited');
    assert.equal(res.details.nzbn, '9429051234567');
    assert.deepEqual(res.details.filesNeedingUpdate, []);
  });

  it('blocks on trading-name-only _facts.js, null postal address, missing NZBN, and invented Labs marker', () => {
    const files = buildReadyRepoFiles();
    files['website/app/legal/_facts.js'] = "const LEGAL_ENTITY = 'GateTest';\nconst POSTAL_ADDRESS = null;\n// no company is registered yet\n";
    files['website/app/legal/terms/terms-content.ts'] = 'export const x = "Tallrig Labs";\n';
    const dir = makeFixture(files);
    const res = mod.checkLegalEntity(dir);
    assert.equal(res.status, mod.STATUS.BLOCKED);
    assert.ok(res.details.filesNeedingUpdate.includes('website/app/legal/_facts.js'));
    assert.ok(res.details.filesNeedingUpdate.includes('website/app/legal/terms/terms-content.ts'));
    assert.ok(res.reasons.some((r) => r.includes('LEGAL_ENTITY')));
    assert.ok(res.reasons.some((r) => r.includes('NZBN')));
    assert.ok(res.reasons.some((r) => r.includes('Tallrig Labs')));
  });

  it('returns NOT CHECKED when legal/_facts.js is missing', () => {
    const dir = makeFixture({});
    const res = mod.checkLegalEntity(dir);
    assert.equal(res.status, mod.STATUS.NOT_CHECKED);
  });
});

describe('Check 2 — catalog-live-prices (control pairs)', () => {
  it('passes when every sale==="checkout" SKU has a real stripePriceIds.live (waitlist SKUs exempt)', () => {
    const dir = makeFixture(buildReadyRepoFiles());
    const res = mod.checkCatalogLivePrices(dir);
    assert.equal(res.status, mod.STATUS.PASSED);
    assert.equal(res.details.checkoutSkuCount, 2);
    assert.equal(res.details.livePriceCount, 2);
    assert.equal(res.details.checkoutSkus.find((s) => s.id === 'no-slop-gate').priceCents, 4900);
  });

  it('blocks when checkout SKUs have missing, placeholder, or test-duplicated live price IDs', () => {
    const files = buildReadyRepoFiles();
    files['website/app/lib/product-catalog.ts'] = [
      'export const STRIPE_TAX_CODE = "txcd_10103001";',
      'export const AUDITS = [',
      '  { id: "missing_sku", name: "Missing", priceCents: 3900, interval: null, sale: "checkout" },',
      '  { id: "fake_sku", name: "Fake", priceCents: 4900, interval: null, sale: "checkout", stripePriceIds: { live: "price_placeholder1234" } },',
      '  { id: "dup_sku", name: "Dup", priceCents: 5900, interval: null, sale: "checkout", stripePriceIds: { test: "price_1SameId998877", live: "price_1SameId998877" } },',
      '];',
    ].join('\n');
    const dir = makeFixture(files);
    const res = mod.checkCatalogLivePrices(dir);
    assert.equal(res.status, mod.STATUS.BLOCKED);
    assert.deepEqual(res.details.missingLivePriceSkus, ['missing_sku']);
    assert.deepEqual(res.details.invalidLivePriceSkus, ['fake_sku', 'dup_sku']);
  });
});

describe('Check 3 — stripe-live-api (control pairs & key redaction)', () => {
  it('returns NOT CHECKED without --live-stripe and makes zero network calls', async () => {
    let called = false;
    const res = await mod.checkStripeLiveApi({
      liveStripe: false,
      env: { STRIPE_SECRET_KEY: SYNTHETIC_LIVE_KEY },
      catalogResult: { details: { checkoutSkus: [] } },
      httpGet: async () => { called = true; throw new Error('must not call network'); },
      timeoutMs: 1000,
    });
    assert.equal(res.status, mod.STATUS.NOT_CHECKED);
    assert.equal(called, false);
  });

  it('blocks test keys when --live-stripe is passed and returns NOT CHECKED when key is unset', async () => {
    const unsetRes = await mod.checkStripeLiveApi({ liveStripe: true, env: {}, catalogResult: {}, httpGet: async () => { throw new Error('unexpected'); }, timeoutMs: 1000 });
    assert.equal(unsetRes.status, mod.STATUS.NOT_CHECKED);
    const testRes = await mod.checkStripeLiveApi({ liveStripe: true, env: { STRIPE_SECRET_KEY: SYNTHETIC_TEST_KEY }, catalogResult: {}, httpGet: async () => { throw new Error('unexpected'); }, timeoutMs: 1000 });
    assert.equal(testRes.status, mod.STATUS.BLOCKED);
    assert.equal(JSON.stringify(testRes).includes(SYNTHETIC_TEST_KEY), false);
  });

  it('passes read-only live Stripe verification when account, prices, tax codes, and webhook match', async () => {
    const dir = makeFixture(buildReadyRepoFiles());
    const catalog = mod.checkCatalogLivePrices(dir);
    const mock = createStripeMock();
    const res = await mod.checkStripeLiveApi({
      liveStripe: true,
      env: { STRIPE_SECRET_KEY: SYNTHETIC_LIVE_KEY },
      catalogResult: catalog,
      httpGet: mock.httpGet,
      timeoutMs: 1000,
    });
    assert.equal(res.status, mod.STATUS.PASSED, JSON.stringify(res.reasons));
    assert.equal(res.details.verifiedPriceCount, 2);
    assert.equal(mock.calls.length, 4);
    assert.equal(JSON.stringify(res).includes(SYNTHETIC_LIVE_KEY), false);
  });

  it('blocks when charges_enabled is false, unit_amount/tax_behavior/tax_code drift, or webhook event is missing', async () => {
    const dir = makeFixture(buildReadyRepoFiles());
    const catalog = mod.checkCatalogLivePrices(dir);
    const mock = createStripeMock({
      account: { id: 'acct_1Bad', charges_enabled: false, business_profile: { url: 'https://example.com' } },
      quickPrice: { id: 'price_1LiveQuick998877', active: true, livemode: true, unit_amount: 100, currency: 'nzd', tax_behavior: 'inclusive', recurring: null, product: { id: 'prod_q', tax_code: 'txcd_wrong' } },
      webhooks: { data: [{ id: 'we_1', url: 'https://gatetest.io/api/stripe-webhook', status: 'enabled', livemode: true, enabled_events: ['checkout.session.completed'] }] },
    });
    const res = await mod.checkStripeLiveApi({
      liveStripe: true,
      env: { STRIPE_SECRET_KEY: SYNTHETIC_LIVE_KEY },
      catalogResult: catalog,
      httpGet: mock.httpGet,
      timeoutMs: 1000,
    });
    assert.equal(res.status, mod.STATUS.BLOCKED);
    assert.ok(res.reasons.some((r) => r.includes('charges_enabled')));
    assert.ok(res.reasons.some((r) => r.includes('unit_amount=100')));
    assert.ok(res.reasons.some((r) => r.includes('tax_behavior="inclusive"')));
    assert.ok(res.reasons.some((r) => r.includes('product.tax_code="txcd_wrong"')));
    assert.ok(res.reasons.some((r) => r.includes('customer.subscription.deleted')));
  });

  it('redacts live key even when upstream error body echoes it verbatim', async () => {
    const dir = makeFixture(buildReadyRepoFiles());
    const catalog = mod.checkCatalogLivePrices(dir);
    const mock = createStripeMock({
      onUrl: () => ({ status: 401, body: JSON.stringify({ error: { message: `Invalid API Key provided: ${SYNTHETIC_LIVE_KEY}` } }) }),
    });
    const res = await mod.checkStripeLiveApi({
      liveStripe: true,
      env: { STRIPE_SECRET_KEY: SYNTHETIC_LIVE_KEY },
      catalogResult: catalog,
      httpGet: mock.httpGet,
      timeoutMs: 1000,
    });
    const serialized = JSON.stringify(res);
    assert.equal(res.status, mod.STATUS.BLOCKED);
    assert.equal(serialized.includes(SYNTHETIC_LIVE_KEY), false, 'live key leaked in JSON output');
    assert.ok(serialized.includes('[REDACTED_KEY]'));
  });
});

describe('Check 4 — compiled-dist (control pairs)', () => {
  it('passes on proprietary package.json, LICENSE, npm-release.js, build:dist, and compiled dist/', () => {
    const dir = makeFixture(buildReadyRepoFiles());
    const res = mod.checkCompiledDist(dir);
    assert.equal(res.status, mod.STATUS.PASSED);
    assert.equal(res.details.proprietaryManifestLicense, true);
    assert.equal(res.details.proprietaryLicenseFile, true);
    assert.equal(res.details.distCompiledPresent, true);
  });

  it('blocks on permissive MIT license, missing build:dist, or raw src/ shipping', () => {
    const files = buildReadyRepoFiles();
    files['package.json'] = JSON.stringify({ name: '@gatetest/cli', version: '2.0.0', license: 'MIT', files: ['bin/', 'src/'], scripts: {} });
    files['LICENSE'] = 'MIT License\nPermission is hereby granted, free of charge, to any person...\n';
    delete files['dist/index.js'];
    const dir = makeFixture(files);
    const res = mod.checkCompiledDist(dir);
    assert.equal(res.status, mod.STATUS.BLOCKED);
    assert.equal(res.details.proprietaryManifestLicense, false);
    assert.equal(res.details.proprietaryLicenseFile, false);
    assert.equal(res.details.hasBuildDistScript, false);
    assert.equal(res.details.shipsRawSrc, true);
  });
});

describe('Check 5 — prod-status & full preflight exit codes (real local HTTP server)', () => {
  it('returns NOT CHECKED when --prod-url is omitted', async () => {
    const res = await mod.checkProdStatus({ prodUrl: null, httpGet: async () => { throw new Error('must not call'); }, timeoutMs: 1000 });
    assert.equal(res.status, mod.STATUS.NOT_CHECKED);
  });

  it('passes against a real HTTP server serving healthy /api/status and /legal/terms (exit 0 when all 5 checks pass)', async () => {
    const dir = makeFixture(buildReadyRepoFiles());
    const stripeMock = createStripeMock();
    await withLocalServer((req, res) => {
      if (req.url === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, alive: true, ready: true, healthy: true, version: '2.0.0', commit: 'abc1234', stripe: { mode: 'live' }, salesPaused: false }));
      } else if (req.url === '/legal/terms') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body>Terms of Service — GateTest Limited</body></html>');
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    }, async (baseUrl) => {
      const report = await mod.runPreflight({
        root: dir,
        liveStripe: true,
        prodUrl: baseUrl,
        env: { STRIPE_SECRET_KEY: SYNTHETIC_LIVE_KEY },
        httpGet: async (url, opts) => (url.startsWith('https://api.stripe.com') ? stripeMock.httpGet(url, opts) : undefined)
          || await new Promise((resolve, reject) => {
            http.get(url, (r) => {
              const chunks = [];
              r.on('data', (c) => chunks.push(c));
              r.on('end', () => resolve({ status: r.statusCode || 0, headers: r.headers, body: Buffer.concat(chunks).toString('utf8') }));
            }).on('error', reject);
          }),
      });
      assert.equal(report.verdict, mod.STATUS.PASSED, JSON.stringify(report.checks, null, 2));
      assert.equal(report.exitCode, 0);
      assert.equal(report.counts.passed, 5);
    });
  });

  it('blocks when /api/status reports salesPaused=true or /legal/terms returns 500', async () => {
    await withLocalServer((req, res) => {
      if (req.url === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ alive: true, ready: true, healthy: true, stripe: { mode: 'test' }, salesPaused: true }));
      } else {
        res.writeHead(500);
        res.end('');
      }
    }, async (baseUrl) => {
      const prod = await mod.checkProdStatus({ prodUrl: baseUrl, timeoutMs: 2000 });
      assert.equal(prod.status, mod.STATUS.BLOCKED);
      assert.ok(prod.reasons.some((r) => r.includes('Stripe mode "test"')));
      assert.ok(prod.reasons.some((r) => r.includes('GATETEST_SALES_PAUSED')));
      assert.ok(prod.reasons.some((r) => r.includes('/legal/terms returned HTTP 500')));
    });
  });

  it('returns exitCode 2 (NOT CHECKED) when all local checks pass but --live-stripe and --prod-url are omitted', async () => {
    const dir = makeFixture(buildReadyRepoFiles());
    const report = await mod.runPreflight({ root: dir });
    assert.equal(report.verdict, mod.STATUS.NOT_CHECKED);
    assert.equal(report.exitCode, 2);
    assert.equal(report.counts.passed, 3);
    assert.equal(report.counts.blocked, 0);
    assert.equal(report.counts.notChecked, 2);
  });
});

describe('Real repository CLI execution (honest pre-incorporation baseline)', () => {
  it('exits 1 with honest BLOCKED on pre-incorporation NZBN + missing live prices and NOT CHECKED on --live-stripe/--prod-url', () => {
    const run = spawnSync(process.execPath, [SCRIPT_PATH, '--json'], {
      cwd: REPO_ROOT,
      env: { ...process.env, STRIPE_SECRET_KEY: SYNTHETIC_LIVE_KEY },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stdout.includes(SYNTHETIC_LIVE_KEY), false, 'CLI must never echo STRIPE_SECRET_KEY');
    const report = JSON.parse(run.stdout);
    assert.equal(report.verdict, mod.STATUS.BLOCKED);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId['legal-entity'].status, mod.STATUS.BLOCKED);
    assert.ok(byId['legal-entity'].details.filesNeedingUpdate.includes('website/app/legal/_facts.js'));
    assert.equal(byId['catalog-live-prices'].status, mod.STATUS.BLOCKED);
    assert.ok(byId['catalog-live-prices'].details.missingLivePriceSkus.includes('quick'));
    assert.equal(byId['stripe-live-api'].status, mod.STATUS.NOT_CHECKED);
    assert.equal(byId['prod-status'].status, mod.STATUS.NOT_CHECKED);
    assert.equal(byId['compiled-dist'].details.proprietaryManifestLicense, true);
    assert.equal(byId['compiled-dist'].details.proprietaryLicenseFile, true);
  });
});
