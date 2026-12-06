'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');

const {
  PROVIDER_KEY_SPECS,
  shannonEntropyBits,
  classifyProviderKeyToken,
  scanTokensForProviderKeys,
} = require('../src/core/provider-key-shapes');

// High-entropy tails without 6-char repeats or sequential runs.
const TAIL_36 = ['9kQ7mW', '2xR5tY', '8pN4vB', '6cZ1fH', '3jD0sL', '7qM2nK'].join('');
const TAIL_35 = ['Sy8kQ7', 'mW2xR5', 'tY9pN4', 'vB6cZ1', 'fH3jD0', 'sL7qM'].join('');
const TAIL_24 = ['7qW3mK', '9pR2vN', '4xT8bL', '6cZ1fH'].join('');
const TAIL_20 = ['9kQ7mW', '2xR5tY', '8pN4vB', '6c'].join('');
const SLACK_BODY = ['739184620518', '849201736452', 'K9mP4xQ7rT2vW8nZ3bL6cF1j'].join('-');

const POSITIVE_CASES = [
  ['anthropic', ['sk', 'ant', 'api03', ''].join('-'), TAIL_36],
  ['gitlab-pat', ['glpat', ''].join('-'), TAIL_20],
  ['npm-token', ['npm', ''].join('_'), TAIL_36],
  ['github-app', ['ghs', ''].join('_'), TAIL_36],
  ['github-app', ['ghu', ''].join('_'), TAIL_36],
  ['github-app', ['ghr', ''].join('_'), TAIL_36],
  ['stripe-restricted', ['rk', 'live', ''].join('_'), TAIL_24],
  ['google-api', ['AI', 'za'].join(''), TAIL_35],
  ['slack-token', ['xoxb', ''].join('-'), SLACK_BODY],
  ['slack-token', ['xoxp', ''].join('-'), SLACK_BODY],
  ['slack-token', ['xoxa', ''].join('-'), SLACK_BODY],
];

describe('PROVIDER_KEY_SPECS & shannonEntropyBits', () => {
  it('exposes frozen specs covering all 7 provider families and 11 prefixes', () => {
    assert.equal(Object.isFrozen(PROVIDER_KEY_SPECS), true);
    assert.equal(PROVIDER_KEY_SPECS.length, 11);
    const families = new Set(PROVIDER_KEY_SPECS.map((s) => s.providerId));
    assert.deepEqual(
      [...families].sort(),
      ['anthropic', 'github-app', 'gitlab-pat', 'google-api', 'npm-token', 'slack-token', 'stripe-restricted'],
    );
    for (const spec of PROVIDER_KEY_SPECS) {
      assert.equal(Object.isFrozen(spec), true);
      assert.equal(typeof spec.prefix, 'string');
      assert.equal(typeof spec.minTotalLen, 'number');
      assert.equal(typeof spec.allowedCharset, 'string');
      assert.equal(typeof spec.minEntropyBits, 'number');
    }
  });

  it('computes exact Shannon entropy in bits per character', () => {
    assert.equal(shannonEntropyBits(''), 0);
    assert.equal(shannonEntropyBits(null), 0);
    assert.equal(shannonEntropyBits('aaaaaaaa'), 0);
    assert.equal(shannonEntropyBits('abababab'), 1);
    assert.equal(shannonEntropyBits('abcdabcd'), 2);
    assert.ok(shannonEntropyBits(TAIL_36) > 4.0);
  });
});

describe('classifyProviderKeyToken — control pairs across all 7 providers', () => {
  it('POSITIVE: matches realistic high-entropy keys and redacts preview', () => {
    for (const [providerId, prefix, body] of POSITIVE_CASES) {
      const token = [prefix, body].join('');
      const res = classifyProviderKeyToken(token);
      assert.equal(res.matched, true, `expected match for ${providerId} (${prefix})`);
      assert.equal(res.providerId, providerId);
      assert.equal(res.suppressedReason, null);
      assert.ok(res.entropyBits >= 3.3, `${providerId} entropy ${res.entropyBits}`);
      assert.ok(res.redactedPreview.startsWith(prefix));
      assert.notEqual(res.redactedPreview, token);
      assert.equal(res.redactedPreview.includes(body), false);
    }
  });

  it('NEGATIVE (elided docs): suppresses elided and templated doc examples for every prefix', () => {
    for (const [providerId, prefix] of POSITIVE_CASES) {
      const elided = [prefix, 'abc...xyz'].join('');
      const masked = [prefix, '\u2022\u2022\u2022\u2022\u2022\u2022'].join('');
      const slot = [prefix, '<your-token>'].join('');
      for (const sample of [elided, masked, slot]) {
        const res = classifyProviderKeyToken(sample);
        assert.equal(res.matched, false, `must suppress ${sample}`);
        assert.equal(res.providerId, providerId);
        assert.equal(res.suppressedReason, 'elided-example');
      }
    }
  });

  it('NEGATIVE (filler, repeated, sequential, low-entropy): suppresses non-secret tokens', () => {
    const docKey = [['sk', 'ant', 'api03', ''].join('-'), 'your_key_here_9kQ7mW2xR5tY8pN4vB6cZ'].join('');
    const docExample = [['AI', 'za'].join(''), 'SyExample9kQ7mW2xR5tY8pN4vB6cZ1fH3j'].join('');
    const repeated = [['glpat', ''].join('-'), 'a'.repeat(24)].join('');
    const repeatedX = [['npm', ''].join('_'), 'x'.repeat(36)].join('');
    const seqNum = [['rk', 'live', ''].join('_'), '1234567890', TAIL_24.slice(0, 14)].join('');
    const seqAlpha = [['ghs', ''].join('_'), 'abcdef', TAIL_36.slice(0, 30)].join('');
    const lowEntBody = 'aB12B2a1a12BBa21aB21Ba12a2B11Ba2B2a1';
    const lowEnt = [['npm', ''].join('_'), lowEntBody].join('');

    assert.equal(classifyProviderKeyToken(docKey).suppressedReason, 'doc-example');
    assert.equal(classifyProviderKeyToken(docExample).suppressedReason, 'doc-example');
    assert.equal(classifyProviderKeyToken(repeated).suppressedReason, 'repeated-pattern');
    assert.equal(classifyProviderKeyToken(repeatedX).suppressedReason, 'repeated-pattern');
    assert.equal(classifyProviderKeyToken(seqNum).suppressedReason, 'sequential-pattern');
    assert.equal(classifyProviderKeyToken(seqAlpha).suppressedReason, 'sequential-pattern');
    assert.equal(classifyProviderKeyToken(lowEnt).suppressedReason, 'low-entropy');
    for (const s of [docKey, docExample, repeated, repeatedX, seqNum, seqAlpha, lowEnt]) {
      assert.equal(classifyProviderKeyToken(s).matched, false);
    }
  });

  it('NEGATIVE (shape boundaries & ordinary strings): stays quiet without inflating suppressions', () => {
    const googleShort = [['AI', 'za'].join(''), TAIL_35.slice(0, 34)].join('');
    const googleLong = [['AI', 'za'].join(''), TAIL_35, 'X'].join('');
    const badCharset = [['npm', ''].join('_'), TAIL_36.slice(0, 35), '/'].join('');
    const quietInputs = [
      googleShort, googleLong, badCharset,
      'npm_config_example_dir', 'AIzaShort', 'glpat-short',
      'ordinary-identifier', '', null, undefined, 42, 'x'.repeat(600),
    ];
    for (const input of quietInputs) {
      const res = classifyProviderKeyToken(input);
      assert.equal(res.matched, false);
      assert.equal(res.providerId, null);
      assert.equal(res.suppressedReason, null);
    }
  });
});

describe('scanTokensForProviderKeys — three-state honesty & batch reporting', () => {
  it('returns BLOCKED on real keys, counts suppressed examples, and never leaks raw token', () => {
    const realAnthropic = [['sk', 'ant', 'api03', ''].join('-'), TAIL_36].join('');
    const realGoogle = [['AI', 'za'].join(''), TAIL_35].join('');
    const elidedSlack = [['xoxb', ''].join('-'), '...'].join('');
    const repeatedGitlab = [['glpat', ''].join('-'), '0'.repeat(24)].join('');

    const out = scanTokensForProviderKeys(new Set([
      'plain-string', elidedSlack, realAnthropic, repeatedGitlab, realGoogle,
    ]));
    assert.equal(out.status, 'BLOCKED');
    assert.equal(out.findings.length, 2);
    assert.equal(out.suppressedExamplesCount, 2);
    assert.equal(out.findings[0].providerId, 'anthropic');
    assert.equal(out.findings[0].index, 2);
    assert.equal(out.findings[1].providerId, 'google-api');
    assert.equal(out.findings[1].index, 4);
    const serialized = JSON.stringify(out);
    assert.equal(serialized.includes(realAnthropic), false);
    assert.equal(serialized.includes(realGoogle), false);
  });

  it('returns PASSED on clean tokens and suppressed doc examples only', () => {
    const out = scanTokensForProviderKeys([
      'hello',
      [['npm', ''].join('_'), 'your_key_here'].join(''),
      [['ghu', ''].join('_'), '...'].join(''),
    ]);
    assert.equal(out.status, 'PASSED');
    assert.deepEqual(out.findings, []);
    assert.equal(out.suppressedExamplesCount, 2);
    assert.deepEqual(scanTokensForProviderKeys([]), {
      status: 'PASSED', findings: [], suppressedExamplesCount: 0,
    });
  });

  it('returns NOT CHECKED for invalid/non-iterable inputs or unchecked non-string entries', () => {
    for (const bad of [null, undefined, 'bare-string', 123, {}, [123, null]]) {
      const out = scanTokensForProviderKeys(bad);
      assert.equal(out.status, 'NOT CHECKED', `expected NOT CHECKED for ${String(bad)}`);
      assert.deepEqual(out.findings, []);
    }
    const realNpm = [['npm', ''].join('_'), TAIL_36].join('');
    const mixed = scanTokensForProviderKeys([null, realNpm]);
    assert.equal(mixed.status, 'BLOCKED');
    assert.equal(mixed.findings.length, 1);
  });
});
