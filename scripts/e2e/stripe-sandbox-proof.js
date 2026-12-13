#!/usr/bin/env node
'use strict';
/**
 * GT-C.28 runner: Stripe Sandbox end-to-end proof of every self-serve SKU.
 * Refuses a live key before any network call; without a key, DB, session secret or webhook secret every
 * SKU reads NOT CHECKED (exit 3), never PASSED and never silently skipped. Otherwise starts Playwright
 * (video + trace) on website/e2e/stripe-sandbox-skus.spec.ts and writes a hashed (and, with
 * PROOF_SIGNING_SECRET, HMAC-signed) evidence file under artifacts/. Operator guide: docs/ops/stripe-sandbox-e2e.md
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const plan = require('./stripe-sandbox-plan');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT_DIR = path.join(ROOT, 'artifacts', 'stripe-sandbox-proof');
const RESULTS = 'stripe-sandbox-results.json';

async function main(env = process.env) {
  const catalog = require(path.join(ROOT, 'website', 'app', 'lib', 'product-catalog.ts'));
  const skus = plan.filterSkus(plan.selfServeSkus(catalog), env);
  const loaded = plan.loadStripeKey(env);
  // The runner provisions the database, session secret and webhook secret itself; only the key can be missing.
  const pre = plan.preflight(skus, { ...env, STRIPE_SECRET_KEY: loaded.key || '', STRIPE_WEBHOOK_SECRET: 'provisioned', DATABASE_URL: 'provisioned', SESSION_SECRET: 'provisioned' });
  let results = pre.results;
  if (!loaded.key && pre.reason) results = results.map((r) => ({ ...r, reason: loaded.reason }));
  if (pre.runnable) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    let infra = null;
    try {
      infra = await require('./stripe-sandbox-infra').start({ root: ROOT, outDir: OUT_DIR, stripeKey: loaded.key, sessionSecret: crypto.randomBytes(24).toString('hex') });
      const resultsFile = path.join(OUT_DIR, RESULTS);
      fs.rmSync(resultsFile, { force: true });
      const r = spawnSync('npx', ['playwright', 'test', 'e2e/stripe-sandbox-skus.spec.ts', '--project=system', '--workers=1', '--reporter=list', '--output', path.join(OUT_DIR, 'recording')], {
        cwd: path.join(ROOT, 'website'), stdio: 'inherit', timeout: 900000,
        env: { ...process.env, ...infra.env, BASE_URL: infra.baseUrl, SANDBOX_PROOF_RESULTS: resultsFile, PLAYWRIGHT_HTML_OPEN: 'never' },
      });
      let raw = null;
      if (fs.existsSync(resultsFile)) {
        try { raw = JSON.parse(fs.readFileSync(resultsFile, 'utf8')); } catch { raw = null; }
      }
      results = raw ? plan.reconcileResults(skus, raw, r.status)
        : skus.map((s) => ({ sku: s.id, state: plan.STATES.FAILED, reason: `the spec wrote no results (playwright exit ${r.status})` }));
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'unknown';
      results = skus.map((s) => ({ sku: s.id, state: plan.STATES.NOT_CHECKED, reason }));
    } finally { if (infra) await infra.stop(); }
  }
  const evidence = plan.buildEvidence(results, { secret: env.PROOF_SIGNING_SECRET || '' });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `evidence-${evidence.generatedAt.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  for (const l of plan.summaryLines(results)) process.stdout.write(`${l}\n`);
  process.stdout.write(`Evidence: ${path.relative(ROOT, file)} (sha256 ${evidence.sha256.slice(0, 16)}...)\n`);
  return plan.exitCodeOf(results);
}

if (require.main === module) main().then((c) => process.exit(c), (e) => { process.stderr.write(`${e && e.message}\n`); process.exit(1); });
module.exports = { main };
