'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SecretsModule = require('../src/modules/secrets');
const { BLOCK_THRESHOLD } = require('../src/core/confidence');

// Assembled at runtime so repository push-protection never sees literal token shapes.
const LIVE_TOKENS = {
  'hyphenated API project key': ['sk', 'proj', '9kLm7Np2Qr4St6Vw8Xy0Za3Bc5De7Fg9Hi'].join('-'),
  'hyphenated API v3 key': ['sk', 'ant', 'api03', '9kLm7Np2Qr4St6Vw8Xy0Za3Bc5De7Fg9Hi'].join('-'),
  'Stripe restricted live key': ['rk', 'live', '9kLm7Np2Qr4St6Vw8Xy0Za3Bc5De'].join('_'),
  'Stripe webhook secret': ['whsec', '9kLm7Np2Qr4St6Vw8Xy0Za3Bc5De7Fg9HiJk'].join('_'),
  'GitHub server token': ['ghs', '9kLm7Np2Qr4St6Vw8Xy0Za3Bc5De7Fg9HiJk2mN4'].join('_'),
  'npm publish token': ['npm', '9kLm7Np2Qr4St6Vw8Xy0Za3Bc5De7Fg9HiJk'].join('_'),
  'SendGrid API key': ['SG', '9kLm7Np2Qr4St6Vw8Xy0Za', '3Bc5De7Fg9HiJk2mN4pQ6rS8tU0vW2xY4zA6bC8dE0f'].join('.'),
};

const QUIET_PLACEHOLDERS = {
  'elided API v3 key': ['sk', 'ant', 'api03', '...'].join('-'),
  'masked webhook secret': `whsec_${'\u2022'.repeat(16)}`,
  'all-x project key': ['sk', 'proj', 'x'.repeat(32)].join('-'),
  'synthetic repeated npm token': ['npm', '0'.repeat(36)].join('_'),
  'synthetic sequential ghs token': ['ghs', '1234567890abcdefghijklmnopqrstuvwxyz12'].join('_'),
};

async function scanDoc(rel, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sec-vendor-'));
  try {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
    const checks = [];
    await new SecretsModule().run(
      { addCheck(id, passed, meta = {}) { checks.push({ id, passed, meta }); }, addInfo() {} },
      { projectRoot: root },
    );
    return checks.filter((c) => !c.passed && !/gitignore/i.test(c.id));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('secrets — modern high-entropy vendor-shaped credentials block in .md/docs', () => {
  for (const [label, tok] of Object.entries(LIVE_TOKENS)) {
    it(`POSITIVE (blocking error in README.md): ${label}`, async () => {
      const found = await scanDoc('README.md', `# Setup Guide\n\nPaste token: ${tok}\n`);
      assert.strictEqual(found.length, 1, `expected 1 finding for ${label}, got ${JSON.stringify(found)}`);
      assert.strictEqual(found[0].meta.severity, 'error');
      assert.ok(
        typeof found[0].meta.confidence === 'number' && found[0].meta.confidence >= BLOCK_THRESHOLD,
        `${label} in README.md must block at confidence >= ${BLOCK_THRESHOLD}`,
      );
    });
  }

  for (const [label, tok] of Object.entries(QUIET_PLACEHOLDERS)) {
    it(`NEGATIVE CONTROL (non-blocking / quiet in docs/SETUP.md): ${label}`, async () => {
      const found = await scanDoc('docs/SETUP.md', `# Setup\n\nKEY=${tok}\n`);
      const blocking = found.filter(
        (f) => f.meta.severity === 'error' && (typeof f.meta.confidence !== 'number' || f.meta.confidence >= BLOCK_THRESHOLD),
      );
      assert.deepStrictEqual(blocking, [], `${label} must never block in documentation`);
    });
  }
});
