'use strict';

// =============================================================================
// docs/ops/credential-inventory.json (ADR-015, GT-S.5, Doctrine #15)
// =============================================================================
// Every secret the website catalogue names has an inventory entry (scope, TTL,
// IP restriction, owner, rotation date, where it lives), and no entry holds a
// value. The catalogue does not mark which names are secrets, so this test
// owns the one classifier (`isSecretName`); a new catalogue name that matches
// it and has no entry fails here with the name.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { catalogueEntries } = require('../website/app/lib/env-catalogue.js');

const FIELDS = ['name', 'purpose', 'scope', 'ttl', 'ipRestricted', 'owner', 'lastRotated', 'where'];
const SECRET_NAME_RE = /(SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY|MASTER_KEY|RECOVERY_CODES|SSH_KEY|_KEY_P8|SIGNING_KEY|DATABASE_URL|CONTROL_AUDIT_KEY|INDEXNOW_KEY|APP_KEY)/;
const NOT_SECRET_RE = /KEY_ID|_BUDGET/;
// Shapes that mean a value was pasted: provider prefixes, PEM, a URL with a
// password, or a long unbroken run (prose has spaces).
const VALUE_SHAPES = [
  /\bsk-[A-Za-z0-9_-]{16,}/, /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{16,}/, /\bglpat-[A-Za-z0-9_-]{10,}/,
  /\bnpm_[A-Za-z0-9]{20,}/, /\b(?:rk|sk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/, /\bAIza[A-Za-z0-9_-]{20,}/,
  /\bhf_[A-Za-z0-9]{20,}/, /\bxox[abprs]-[A-Za-z0-9-]{10,}/, /\bAKIA[A-Z0-9]{12,}/,
  /-----BEGIN [A-Z ]*KEY-----/, /:\/\/[^\s/:@]+:[^\s/@]{3,}@/, /[A-Za-z0-9+/_=-]{40,}/,
];

const isSecretName = (n) => SECRET_NAME_RE.test(n) && !NOT_SECRET_RE.test(n);
const looksLikeValue = (text) => VALUE_SHAPES.some((re) => re.test(text));
const load = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/ops/credential-inventory.json'), 'utf8'));

describe('the credential inventory', () => {
  const inv = load();
  const byName = new Map(inv.credentials.map((c) => [c.name, c]));

  it('has an entry for every catalogue secret', () => {
    const secrets = catalogueEntries().map((e) => e.name).filter(isSecretName);
    assert.ok(secrets.length > 30, 'the classifier found the catalogue secrets (not a vacuous pass)');
    const missing = secrets.filter((n) => !byName.has(n));
    assert.deepEqual(missing, [], `catalogue secrets with no inventory entry: ${missing.join(', ')}`);
  });

  it('every entry has every field, with ipRestricted true, false, "unsupported" or "unknown"', () => {
    for (const c of inv.credentials) {
      for (const f of FIELDS) assert.ok(f in c, `${c.name} lacks ${f}`);
      assert.ok([true, false, 'unsupported', 'unknown'].includes(c.ipRestricted), `${c.name} ipRestricted`);
      assert.ok(c.lastRotated === null || /^\d{4}-\d{2}-\d{2}$/.test(c.lastRotated), `${c.name} lastRotated`);
      assert.ok(['vault', 'env file', 'Merjax repo secret', 'box'].includes(c.where), `${c.name} where: ${c.where}`);
    }
  });

  it('no name appears twice', () => assert.equal(byName.size, inv.credentials.length));

  it('no field holds a value', () => {
    for (const c of inv.credentials) {
      for (const f of FIELDS) {
        if (typeof c[f] === 'string') assert.ok(!looksLikeValue(c[f]), `${c.name}.${f} looks like a credential value`);
      }
    }
  });

  it('records the npm publish token that lives outside the web catalogue', () => {
    assert.ok(byName.has('NPM_TOKEN'));
  });
});

describe('control pairs: the checks can fail', () => {
  it('the classifier catches a secret name and leaves a plain setting alone', () => {
    assert.ok(isSecretName('STRIPE_SECRET_KEY'));
    assert.ok(!isSecretName('NEXT_PUBLIC_BASE_URL'));
    assert.ok(!isSecretName('APNS_KEY_ID'));
  });

  it('the value detector fires on pasted values and stays quiet on prose', () => {
    const fake = ['sk-ant-api03-', 'a'.repeat(30)].join('');
    assert.ok(looksLikeValue(fake));
    assert.ok(looksLikeValue(['ghp_', 'b'.repeat(24)].join('')));
    assert.ok(looksLikeValue('postgres://app:hunter22@db/x'));
    assert.ok(looksLikeValue('c'.repeat(48)));
    assert.ok(!looksLikeValue('granular, may publish both packages; bypasses 2FA'));
    assert.ok(!looksLikeValue('GateTest-generated random value; no provider'));
  });

  it('a catalogue secret missing from an inventory is reported by name', () => {
    const have = new Set(['SESSION_SECRET']);
    const missing = ['SESSION_SECRET', 'STRIPE_SECRET_KEY'].filter((n) => !have.has(n));
    assert.deepEqual(missing, ['STRIPE_SECRET_KEY']);
  });
});
