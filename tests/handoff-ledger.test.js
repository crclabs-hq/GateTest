// =============================================================================
// HANDOFF LEDGER — docs/handoff/LEDGER.json (ENGINEERING_STANDARD §8)
// =============================================================================
// Accounts are interchangeable; state lives in the repo. The ledger is the
// one register of in-flight work, and every reference in it must be openable
// by ANY account. The failure that earned the rule (Craig, 2026-10-11, ahead
// of the account handover): work recorded against container paths, session
// ids and scratchpads dies with the account, and the next one starts blind.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'docs', 'handoff', 'LEDGER.json');
const KINDS = ['pr', 'branch', 'decision', 'box-step', 'watch'];

// Reference shapes only one account/machine/session can open. Each pattern
// carries the reason it is banned.
const ACCOUNT_BOUND = [
  [/\/tmp\//, 'a container temp path'],
  [/scratchpad/i, 'a session scratchpad'],
  [/session_[0-9A-Za-z]{10,}/, 'a session id'],
  [/\bwt-[a-z0-9]/, 'a machine-local worktree name'],
  [/\/home\/user\//, 'a container home path'],
  [/\/ci-work\//, 'a runner container path'],
  [/[A-Za-z]:[\\/]/, 'a Windows drive path'],
];

function loadLedger() {
  return JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
}

function accountBoundIn(text) {
  for (const [re, why] of ACCOUNT_BOUND) {
    if (re.test(text)) return why;
  }
  return null;
}

describe('handoff ledger — schema and portability', () => {
  it('exists, parses, and carries the required top-level fields', () => {
    const ledger = loadLedger();
    assert.match(ledger.asOf, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, 'asOf is an ISO timestamp');
    assert.ok(ledger.codeOfRecord.includes('gluecron.com'), 'names the code of record');
    assert.match(ledger.mergeContract, /GREEN .* independent review/s, 'states the merge contract');
    assert.ok(Array.isArray(ledger.entries), 'entries is an array');
  });

  it('every entry has an id, a known kind, a ref, a state and a next action', () => {
    for (const e of loadLedger().entries) {
      assert.match(e.id, /^[a-z0-9-]+$/, `id "${e.id}" is a stable slug`);
      assert.ok(KINDS.includes(e.kind), `${e.id}: kind "${e.kind}" is one of ${KINDS.join('/')}`);
      for (const field of ['title', 'ref', 'state', 'nextAction', 'owner']) {
        assert.ok(
          typeof e[field] === 'string' && e[field].trim().length > 0,
          `${e.id}: ${field} is a non-empty string`,
        );
      }
    }
  });

  it('ids are unique', () => {
    const ids = loadLedger().entries.map((e) => e.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  it('no reference in the ledger is account-bound — any account can open every entry', () => {
    const offenders = [];
    for (const e of loadLedger().entries) {
      for (const field of ['title', 'ref', 'state', 'nextAction', 'owner']) {
        const why = accountBoundIn(String(e[field] || ''));
        if (why) offenders.push(`${e.id}.${field}: ${why}`);
      }
    }
    assert.deepEqual(offenders, [], `\naccount-bound references in the ledger:\n${offenders.join('\n')}`);
  });

  it('an open-PR entry pins a head SHA or says when it is set', () => {
    for (const e of loadLedger().entries.filter((x) => x.kind === 'pr')) {
      assert.ok(
        /^[0-9a-f]{40}$/.test(e.head || '') || /set at push/i.test(e.head || ''),
        `${e.id}: head is a full SHA or the documented "set at push" placeholder`,
      );
    }
  });

  it('control: the account-bound detector actually fires on each banned shape', () => {
    // Doctrine #3 — a probe that reports silence needs its positive control.
    const bad = [
      '/tmp/claude-0/x', 'the scratchpad dir', 'session_01VutAbCdEfGh', 'in wt-993 now',
      '/home/user/gatetest', '/ci-work/run-1/checkout',
      // The review of this PR found the Windows pattern dead (it required the
      // pre-JSON-parse double backslash) BECAUSE it was the one shape with no
      // positive control — the control list is complete now and stays so.
      'C:\\Users\\craig\\gatetest', 'resume from D:/work/gatetest',
    ];
    for (const s of bad) assert.ok(accountBoundIn(s), `must flag: ${s}`);
    // ...and stays quiet on the portable shapes the ledger is made of.
    const good = [
      'crclabs-hq/GateTest#999', 'branch fix/time-to-verdict-flake-1011',
      '5d46abf04bb53b0818120bdc3eef25891a4d48de', 'docs/deploy/PULL-DEPLOY.md',
      'gluecron.com/ccantynz/gatetest/settings/secrets', 'Gluecron gate run c165bbf5',
    ];
    for (const s of good) assert.equal(accountBoundIn(s), null, `must not flag: ${s}`);
  });

  const SECRET_SHAPES =
    /(sk-ant-|ghp_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,}|gh[osu]_[0-9A-Za-z]{20,}|npm_[0-9A-Za-z]{20,}|gtmcp_[0-9A-Za-z]{20,}|AKIA[0-9A-Z]{16})/;

  it('neither handoff file holds a secret-looking value', () => {
    const checklist = fs.readFileSync(path.join(ROOT, 'docs', 'handoff', 'ACCOUNT_HANDOFF.md'), 'utf8');
    assert.match(checklist, /locations only/i, 'states the locations-only rule');
    assert.doesNotMatch(checklist, SECRET_SHAPES);
    assert.doesNotMatch(fs.readFileSync(LEDGER_PATH, 'utf8'), SECRET_SHAPES);
  });

  it('control: the secret sweep fires on each planted token shape', () => {
    for (const planted of [
      'sk-ant-abc', 'ghp_' + 'a'.repeat(24), 'github_pat_' + 'a'.repeat(24),
      'gho_' + 'a'.repeat(24), 'npm_' + 'a'.repeat(24), 'gtmcp_' + 'a'.repeat(24),
      'AKIA' + 'A'.repeat(16),
    ]) {
      assert.match(planted, SECRET_SHAPES, `must flag: ${planted.slice(0, 12)}…`);
    }
  });

  it('every string value in the ledger is swept, not just the five named fields', () => {
    // Closes the smuggling hole the review named: a future unlisted field
    // (a "note") must not carry an account-bound reference either.
    const offenders = [];
    (function sweep(node, at) {
      if (typeof node === 'string') {
        const why = accountBoundIn(node);
        if (why) offenders.push(`${at}: ${why}`);
      } else if (Array.isArray(node)) {
        node.forEach((v, i) => sweep(v, `${at}[${i}]`));
      } else if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) sweep(v, `${at}.${k}`);
      }
    })(loadLedger(), 'ledger');
    assert.deepEqual(offenders, [], `\naccount-bound references anywhere in the ledger:\n${offenders.join('\n')}`);
  });
});
