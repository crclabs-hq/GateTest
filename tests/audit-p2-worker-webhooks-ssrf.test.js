'use strict';

// Control-pair tests for Gate Audit P2 Security & Reliability Batch (P2-3, P2-5, P2-8):
//  - P2-5: scan-worker-process classifies signal-killed children (code=null, signal=SIGKILL)
//          as exited errors instead of clean empty responses.
//  - P2-8: /api/heal/sentry-webhook and /api/scan/ci-fix use timingSafeEqual for secret checks.
//  - P2-3: ssrf module does NOT treat dotless hostname.endsWith('example.com') as an allowlist
//          guard (bypassed by evil-example.com), while dot-anchored endsWith('.example.com') stays quiet.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { exchangeOver } = require('../website/app/lib/scan-worker-process');
const SsrfModule = require('../src/modules/ssrf');
const { TestResult } = require('../src/core/runner');

const ROOT = path.resolve(__dirname, '..');

describe('P2-5: scan-worker-process signal-kill (OOM SIGKILL) classification', () => {
  it('reports an error when child terminates by signal with code=null (control: exit 0 succeeds)', async () => {
    const killed = await exchangeOver(() => {
      let endCb = null;
      return {
        onData() {},
        onError() {},
        onEnd(fn) { endCb = fn; },
        send() { setImmediate(() => endCb({ code: null, signal: 'SIGKILL' })); },
        kill() {},
      };
    }, { job: 1 }, { wallClockMs: 5000, maxResultBytes: 1024 });
    assert.match(killed.error || '', /scan child exited SIGKILL/);

    const clean = await exchangeOver(() => {
      let dataCb = null;
      let endCb = null;
      return {
        onData(fn) { dataCb = fn; },
        onError() {},
        onEnd(fn) { endCb = fn; },
        send() { setImmediate(() => { dataCb(Buffer.from('{"ok":true}')); endCb(null); }); },
        kill() {},
      };
    }, { job: 1 }, { wallClockMs: 5000, maxResultBytes: 1024 });
    assert.equal(clean.error, undefined);
    assert.equal(clean.text, '{"ok":true}');
  });
});

describe('P2-8: constant-time secret comparisons on sentry-webhook and ci-fix', () => {
  it('sentry-webhook and ci-fix both use crypto.timingSafeEqual instead of ===/!==', () => {
    const sentry = fs.readFileSync(path.join(ROOT, 'website/app/api/heal/sentry-webhook/route.ts'), 'utf8');
    const ciFix = fs.readFileSync(path.join(ROOT, 'website/app/api/scan/ci-fix/route.ts'), 'utf8');
    assert.match(sentry, /\btimingSafeEqual\(/);
    assert.doesNotMatch(sentry, /return header === expected;/);
    assert.match(ciFix, /\btimingSafeEqual\(/);
    assert.doesNotMatch(ciFix, /if \(bearer !== cronSecret\)/);
  });
});

describe('P2-3: SSRF dotless endsWith("example.com") bypass', () => {
  it('flags fetch guarded only by hostname.endsWith("example.com"), while dot-anchored endsWith(".example.com") stays quiet (control pair)', async () => {
    const dir = makeTempDir('gt-p2-ssrf-');
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      const badFile = path.join(dir, 'src', 'bad.js');
      const goodFile = path.join(dir, 'src', 'good.js');
      fs.writeFileSync(badFile, [
        'async function handler(req, res) {',
        '  const target = req.body.url;',
        '  const host = new URL(target).hostname;',
        "  if (!host.endsWith('example.com')) return res.status(400).end();",
        '  const r = await fetch(target);',
        '  return res.json(await r.json());',
        '}',
      ].join('\n'));
      fs.writeFileSync(goodFile, [
        'async function handler(req, res) {',
        '  const target = req.body.url;',
        '  const host = new URL(target).hostname;',
        "  if (!host.endsWith('.example.com')) return res.status(400).end();",
        '  const r = await fetch(target);',
        '  return res.json(await r.json());',
        '}',
      ].join('\n'));

      const mod = new SsrfModule();
      const badRes = new TestResult('ssrf');
      await mod.run(badRes, { projectRoot: dir });
      assert.ok(badRes.checks.some((c) => !c.passed && String(c.file).endsWith('bad.js')), 'dotless endsWith("example.com") must still be flagged as SSRF');
      assert.equal(badRes.checks.filter((c) => !c.passed && String(c.file).endsWith('good.js')).length, 0, 'control: dot-anchored endsWith(".example.com") stays quiet');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
