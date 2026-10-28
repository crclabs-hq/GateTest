'use strict';
/**
 * Plain words for every reason the secrets panel can be given (GT-F.96).
 *
 * The vault's store-error codes are COLLECTED by reading the source that emits
 * them (crypto.js, store.js, http.ts, panel.js), so a new code with no words
 * fails here rather than reaching the owner as a bare code. The Tallrig pull's
 * codes are the list the status file may carry (their one home is the box's
 * pull script and the runbook); each needs words too. Every check has a
 * positive control.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LIB = path.join(ROOT, 'website', 'app', 'lib', 'secrets');
const read = (f) => fs.readFileSync(f, 'utf8');
const reasons = require(path.join(LIB, 'reasons.js'));

/** Every store-error code the vault's own source can emit. */
function collectVaultCodes() {
  const crypto = read(path.join(LIB, 'crypto.js'));
  const store = read(path.join(LIB, 'store.js'));
  const http = read(path.join(LIB, 'http.ts'));
  const panel = read(path.join(LIB, 'panel.js'));
  const codes = new Set();
  const labels = new Set([...crypto.matchAll(/decodeKey\([^)]*?,\s*'(master_key\w*)'\)/g)].map((m) => m[1]));
  const suffixes = [...crypto.matchAll(/StoreUnavailable\(`\$\{label\}_(\w+)`/g)].map((m) => m[1]);
  for (const l of labels) for (const s of suffixes) codes.add(`${l}_${s}`);
  for (const m of crypto.matchAll(/StoreUnavailable\('(\w+)'/g)) codes.add(m[1]);
  for (const m of store.matchAll(/const (?:AUDIT_UNAVAILABLE|ROLLBACK_FAILED) = '(\w+)'/g)) codes.add(m[1]);
  for (const m of store.matchAll(/: '(store_unavailable)'/g)) codes.add(m[1]);
  for (const m of http.matchAll(/reason:\s*"(\w+)"/g)) codes.add(m[1]);
  for (const m of panel.matchAll(/`(database_unavailable): /g)) codes.add(m[1]);
  for (const m of panel.matchAll(/storeError: reason|reason: 'store_unavailable'/g)) codes.add('store_unavailable');
  return { codes: [...codes].sort(), labels: [...labels], suffixes };
}

// The pull's reason codes (status file `reason`), per the ADR-002 rev 2 builders' brief and review.
const PULL_CODES = [
  'tenant_mismatch', 'tenant_unverifiable', 'empty_response', 'http_401', 'http_5xx', 'network', 'timeout',
  'bad_json', 'rate_limited', 'status_missing', 'status_schema_unknown', 'never_pulled', 'last_pull_failed',
  'would_drop_keys',
];
const REFUSED_CODES = ['not_in_catalogue', 'reserved_name', 'invalid_name'];

describe('every vault store-error code has plain words', () => {
  const { codes, labels, suffixes } = collectVaultCodes();

  it('POSITIVE CONTROL: the collector finds the codes it must', () => {
    assert.deepEqual(labels.sort(), ['master_key', 'master_key_next']);
    assert.ok(suffixes.length >= 6, `key problem suffixes: ${suffixes}`);
    for (const c of ['master_key_missing', 'master_key_next_is_example', 'key_not_loaded', 'database_url_missing',
      'database_unavailable', 'decrypt_failed', 'audit_unavailable', 'audit_unavailable_rollback_failed', 'store_unavailable']) {
      assert.ok(codes.includes(c), `collector missed ${c}`);
    }
  });

  it('every collected code has a title and a fix, and the title is not the code', () => {
    for (const code of codes) {
      const r = reasons.reasonFor(code);
      assert.equal(r.known, true, `${code} has no entry in reasons.js`);
      assert.ok(r.title.length > 10 && r.fix.length > 10, code);
      assert.notEqual(r.title, code);
      assert.doesNotMatch(r.title, /^[a-z_]+$/, `${code}: title reads as a bare code`);
    }
  });

  it('every runbook anchor is a real heading in docs/ops/secrets-panel.md', () => {
    const doc = read(path.join(ROOT, 'docs', 'ops', 'secrets-panel.md'));
    const slugs = new Set([...doc.matchAll(/^#{1,4} (.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-')));
    assert.ok(slugs.size > 10, 'control: headings were read');
    for (const code of codes) {
      const rb = reasons.reasonFor(code).runbook;
      const [file, anchor] = rb.split('#');
      assert.equal(file, reasons.RUNBOOK_FILE);
      assert.ok(slugs.has(anchor), `${code}: no heading for #${anchor}`);
    }
  });

  it('CONTROL: a code nobody wrote words for is honest, and still shows the code', () => {
    const r = reasons.reasonFor('planted_new_failure_mode');
    assert.equal(r.known, false);
    assert.match(r.title, /planted_new_failure_mode/);
    assert.ok(!codes.includes('planted_new_failure_mode'));
  });

  it('a detail after the colon is kept, the code is the part before it', () => {
    const r = reasons.reasonFor('database_unavailable: connection refused');
    assert.equal(r.code, 'database_unavailable');
    assert.equal(r.detail, 'connection refused');
  });
});

describe('every Tallrig pull reason has plain words', () => {
  it('each listed pull code has {title, fix} and points at the pull runbook', () => {
    for (const code of PULL_CODES) {
      const r = reasons.reasonFor(code, 'pull');
      assert.equal(r.known, true, `${code} has no entry`);
      assert.ok(r.title.length > 10 && r.fix.length > 10, code);
      assert.equal(r.runbook, reasons.PULL_RUNBOOK_FILE);
      assert.doesNotMatch(r.title, /^[a-z0-9_]+$/);
    }
  });

  it('refused-name codes have words, and not_in_catalogue names the fix', () => {
    for (const code of REFUSED_CODES) assert.equal(reasons.reasonFor(code, 'pull').known, true, code);
    assert.match(reasons.reasonFor('not_in_catalogue', 'pull').fix, /GATETEST_TALLRIG_EXTRA_NAMES/);
  });

  it('any 5xx status reads as http_5xx; an unlisted status is honest and shows its code', () => {
    assert.equal(reasons.reasonFor('http_503', 'pull').code, 'http_5xx');
    const r = reasons.reasonFor('http_418', 'pull');
    assert.equal(r.known, false);
    assert.match(r.title, /http_418/);
  });

  it('rate_limited says one pull per 2 minutes; the key variable is TALLRIG_ENV_PULL_KEY, never the mail key', () => {
    assert.match(reasons.reasonLine('rate_limited', 'pull'), /2 minutes/);
    for (const [, v] of Object.entries({ ...reasons.PULL_REASONS, ...reasons.REFUSED_REASONS, ...reasons.REQUEST_REASONS })) {
      assert.doesNotMatch(`${v.title} ${v.fix}`, /TALLRIG_API_KEY/);
    }
    assert.match(reasons.reasonLine('http_401', 'pull'), /TALLRIG_ENV_PULL_KEY/);
  });

  it('the three ways "Pull now" itself can fail each have words', () => {
    for (const code of ['pull_dir_missing', 'pull_dir_not_writable', 'pull_request_failed']) {
      assert.equal(reasons.reasonFor(code, 'pull').known, true, code);
    }
  });

  it('a store code is not a pull code, and the reverse (kinds stay apart)', () => {
    assert.equal(reasons.reasonFor('network', 'store').known, false);
    assert.equal(reasons.reasonFor('master_key_missing', 'pull').known, false);
  });
});

describe('controlReason words every disabled control', () => {
  it('a store that is not ready is worded from its actual cause, not "master key"', () => {
    const db = reasons.controlReason('set', { storeReady: false, storeError: 'database_unavailable: connection refused' });
    assert.match(db.title, /database/i);
    assert.doesNotMatch(`${db.title} ${db.fix}`, /master key/i);
    const key = reasons.controlReason('set', { storeReady: false, storeError: 'master_key_missing' });
    assert.match(key.title, /master key/i);
  });

  it('enabled controls have no reason; verify, reveal and delete say their own', () => {
    assert.equal(reasons.controlReason('set', { storeReady: true }), null);
    assert.match(reasons.controlReason('verify', { storeReady: true, state: 'missing' }).title, /nothing to verify/);
    assert.match(reasons.controlReason('reveal', { storeReady: true, inStore: false }).title, /Not in the store/);
    assert.equal(reasons.controlReason('verify', { storeReady: true, state: 'set' }), null);
    assert.equal(reasons.controlReason('verify', { storeReady: false, state: 'set' }), null, 'verify never needs the store');
  });
});

describe('copy hygiene', () => {
  it('no vendor or model name in the reasons', () => {
    const src = read(path.join(LIB, 'reasons.js'));
    assert.doesNotMatch(src, /\b(claude|anthropic|openai|gpt|fable|sonnet|opus|haiku)\b/i);
  });
});

describe('every reason code the box pull can write has plain words', () => {
  const reasonsMod = require('../website/app/lib/secrets/reasons.js');
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'deploy', 'tallrig-env-pull.js'), 'utf8');
  const contract = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'secrets', 'tallrig-pull-contract.js'), 'utf8');
  const codes = new Set();
  for (const text of [src, contract]) {
    for (const m of text.matchAll(/reason:\s*'([a-z][a-z0-9_]*)'/g)) codes.add(m[1]);
    for (const m of text.matchAll(/return '([a-z]+_[a-z0-9_]+)'/g)) codes.add(m[1]);
    for (const m of text.matchAll(/\bfail\(\s*'([a-z][a-z0-9_]*)'/g)) codes.add(m[1]);
    for (const m of text.matchAll(/\breason\s*=\s*'([a-z][a-z0-9_]*)'/g)) codes.add(m[1]);
  }
  for (const c of ['http_401', 'http_403', 'http_429', 'http_4xx', 'http_5xx', 'network', 'pull_overdue']) codes.add(c);
  it('the collector found the pull codes (control: it is not reading an empty list)', () => {
    assert.ok(codes.has('tenant_mismatch') && codes.has('would_drop_keys') && codes.has('no_pull_key') && codes.has('write_failed') && codes.size >= 15, [...codes].join(','));
  });
  for (const code of codes) {
    it(`${code} has words`, () => {
      const r = reasonsMod.reasonFor(code, 'pull');
      assert.equal(r.known, true, `${code} falls back to the generic message`);
    });
  }
});
