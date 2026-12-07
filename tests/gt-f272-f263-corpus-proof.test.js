'use strict';

// GT-F.272 & GT-F.263 corpus proof integrity and real-world FP regression control pairs.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MoneyFloatModule = require('../src/modules/money-float');
const { scanTsStringsFallback } = require('../src/core/syntax-ts-parse');

const ROOT = path.resolve(__dirname, '..');
const PROOF_PATH = path.join(ROOT, 'docs/proofs/gt-f272-f263-corpus-validation-2026-12-07.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus/real-world.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus/holdout/list.json');

async function scanMoneyFloat(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f272-proof-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/sample.js'), `import Stripe from 'stripe';\n${code}\n`);
    const checks = [];
    await new MoneyFloatModule().run(
      { addCheck(name, passed, meta = {}) { checks.push({ name, passed, ...meta }); } },
      { projectRoot: root },
    );
    return checks.filter((c) => c.passed === false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('GT-F.272 & GT-F.263 corpus validation proof integrity', () => {
  const proof = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
  const realWorld = JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8'));
  const holdout = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));

  it('proof JSON is internally consistent and disjoint from holdout/list.json and real-world.json', () => {
    assert.deepEqual(proof.planItems, ['GT-F.272', 'GT-F.263']);
    assert.equal(proof.holdoutOverlapChecked, true);
    assert.equal(proof.holdoutOverlapCount, 0);

    const holdoutUrls = new Set(holdout.repos.map((r) => r.url.toLowerCase()));
    const rwUrls = new Set(realWorld.repos.map((r) => r.url.replace(/\.git$/, '').toLowerCase()));
    const oss = proof.gtF272MoneyFloatOss;
    assert.equal(oss.repositories.length, oss.distinctRepositories);
    assert.equal(oss.repositories.reduce((s, r) => s + r.filesScanned, 0), oss.filesScanned);
    assert.equal(oss.repositories.reduce((s, r) => s + r.unparsedFiles, 0), oss.unparsedFiles);
    assert.equal(oss.repositories.reduce((s, r) => s + r.blockingTotal, 0), oss.blockingTotal);
    assert.equal(oss.repositories.reduce((s, r) => s + r.truePositives, 0), oss.truePositives);
    assert.equal(oss.repositories.reduce((s, r) => s + r.falsePositives, 0), oss.falsePositives);
    assert.equal(oss.truePositives + oss.falsePositives, oss.blockingTotal);
    assert.equal(oss.suppressedDisplaySamples.length, oss.displayOnlyCentsDiv100Suppressed);
    for (const r of oss.repositories) {
      assert.match(r.sha, /^[0-9a-f]{40}$/, r.repo);
      assert.equal(holdoutUrls.has(r.url.toLowerCase()), false, `holdout overlap: ${r.repo}`);
      assert.equal(rwUrls.has(r.url.toLowerCase()), false, `real-world overlap: ${r.repo}`);
    }
  });

  it('GT-F.263 20-repo real-world corpus section matches pinned SHAs, NodeGoat floor, and three-state honesty', () => {
    const rw = proof.gtF263RealWorldCorpus;
    assert.equal(rw.repos.length, realWorld.repos.length);
    assert.equal(rw.changedRuleRegressions, 0);
    assert.equal(rw.nodeGoatPlantedFiring, rw.nodeGoatPlantedTotal);
    assert.ok(rw.nodeGoatBlocking >= rw.nodeGoatFloor);

    const byName = new Map(rw.repos.map((r) => [r.repo, r]));
    for (const m of realWorld.repos) {
      const rec = byName.get(m.name);
      assert.ok(rec, `missing repo ${m.name}`);
      assert.equal(rec.sha, m.sha, `SHA mismatch for ${m.name}`);
      if (typeof m.maxBlocking === 'number') {
        assert.equal(rec.withinBound, rec.blocking <= m.maxBlocking, m.name);
      } else {
        assert.equal(rec.withinBound, rec.blocking >= m.minBlocking, m.name);
      }
    }
    assert.equal(rw.repos.filter((r) => r.withinBound).length, rw.reposWithinBound);
    assert.equal(byName.get('express').changedRulesBlocking, 0);
  });
});

describe('GT-F.272 real-world control pair: numeral(.../100).format() vs numeric coercion / stored float', () => {
  it('QUIET on display-only .format() chains and binary string concatenation (atareshawty/SpendingTracker shape)', async () => {
    for (const code of [
      'value.formattedCost = numeral(value.cost / 100).format(moneyFormatString);',
      'purchase.formattedCost = numeral(purchase.cost / 100).format("$0,0.00");',
      'export const s = (cents / 100).format("0.00");',
      'export const s = \'$\' + (numeral(cents / 100).format("0.00"));',
      'export const s = \'$\' + Intl.NumberFormat("en-US").format(cents / 100);',
      'export const s = \'$\' + new Intl.NumberFormat("en-US").format(cents / 100);',
      'export const s = a + (numeral(cents / 100).format("0.00"));',
    ]) {
      assert.deepEqual((await scanMoneyFloat(code)).map((h) => h.name), [], code);
    }
  });

  it('MUST FIRE on coerced formatter wraps and stored-float + multiply (stripe-samples/checkout-one-time shape)', async () => {
    for (const code of [
      'export const n = Number(numeral(cents / 100).format("0.00"));',
      'export const n = parseFloat(numeral(cents / 100).format("0.00"));',
      'export const n = parseInt(numeral(cents / 100).format("0.00"), 10);',
      'export const n = +numeral(cents / 100).format("0.00");',
      'export const n = +(numeral(cents / 100).format("0.00"));',
      'export const n = +(Intl.NumberFormat("en-US").format(cents / 100));',
      'export const n = +Intl.NumberFormat("en-US").format(cents / 100);',
      'export const n = +new Intl.NumberFormat("en-US").format(cents / 100);',
      'export const n = +new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);',
      'amount = zeroDecimalCurrency ? amount : amount / 100;\nconst total = (quantity * amount).toFixed(2);',
    ]) {
      assert.ok((await scanMoneyFloat(code)).some((h) => h.name.startsWith('money-float:arithmetic:')), code);
    }
  });
});

describe('GT-F.263 real-world control pair: nested JSX inside {expr && (<>...)} vs broken JS string', () => {
  it('QUIET on apostrophes in nested JSX fragments and map callbacks (vercel/nextjs-subscription-payments shape)', () => {
    const emailSignInShape = [
      'export function EmailSignIn({ allowPassword }: { allowPassword: boolean }) {',
      '  return (',
      '    <div>',
      '      {allowPassword && (',
      '        <>',
      '          <p><Link href="/signup">Don\'t have an account? Sign up</Link></p>',
      '        </>',
      '      )}',
      '    </div>',
      '  );',
      '}',
    ].join('\n');
    const mapShape = 'export const List = ({ items }: { items: string[] }) => <ul>{items.map((x) => <li key={x}>It\'s {x}</li>)}</ul>;\n';
    assert.equal(scanTsStringsFallback(emailSignInShape, true), null);
    assert.equal(scanTsStringsFallback(mapShape, true), null);
  });

  it('MUST FIRE on unterminated JS string inside nested JSX expression or nested JSX attribute', () => {
    const brokenExpr = 'export const C = ({ ok }: { ok: boolean }) => <div>{ok && (() => {\n  const msg = \'Don\'t break\';\n  return <p>{msg}</p>;\n})()}</div>;\n';
    const brokenAttr = 'export const C = ({ ok }: { ok: boolean }) => <div>{ok && (\n  <Link title=\'Can\'t save\'>ok</Link>\n)}</div>;\n';
    assert.equal(scanTsStringsFallback(brokenExpr, true)?.line, 2);
    assert.equal(scanTsStringsFallback(brokenAttr, true)?.line, 2);
  });
});
