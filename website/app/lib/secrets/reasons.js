'use strict';
/**
 * Plain-words reasons for every store-not-ready code, and for the controls the
 * panel disables for a reason of their own.
 *
 * One definition (Doctrine 4): the codes come from crypto.js (key problems),
 * store.js (audit), http.ts (database_url_missing, decrypt_failed,
 * database_error) and panel.js (database_unavailable). tests/
 * admin-secrets-reasons.test.js reads those files and fails when a code is
 * emitted that has no entry here.
 *
 * Each entry: { title, fix, runbook }. `runbook` is a heading anchor in
 * docs/ops/secrets-panel.md (the test checks the heading exists). Nothing here
 * ever sees a secret value.
 */

const RUNBOOK_FILE = 'docs/ops/secrets-panel.md';
const link = (anchor) => `${RUNBOOK_FILE}#${anchor}`;

const KEY_SLOTS = {
  master_key: { env: 'GATETEST_SECRETS_MASTER_KEY', what: 'The master key' },
  master_key_next: { env: 'GATETEST_SECRETS_MASTER_KEY_NEXT', what: 'The rotation key' },
};

const ANCHORS = {
  key_missing: 'the-master-key-is-not-set',
  key_unusable: 'the-master-key-is-not-a-usable-key',
  key_shared: 'the-master-key-is-shared-or-an-example',
  next_key: 'the-rotation-key-next-is-wrong',
  key_not_loaded: 'the-key-that-encrypted-a-value-is-not-loaded',
  decrypt_failed: 'a-stored-value-cannot-be-decrypted',
  database_url_missing: 'the-database-is-not-configured',
  database_unavailable: 'the-database-did-not-answer',
  audit_unavailable: 'the-audit-trail-could-not-be-written',
  other: 'anything-else',
};

const KEY_PROBLEMS = [
  ['missing', (s) => ({ title: `${s.what} is not set`, fix: `Add ${s.env} to the box env file, then restart the service.` }), 'missing'],
  ['malformed', (s) => ({ title: `${s.what} is not valid`, fix: `${s.env} must be 64 hex characters or base64 of 32 bytes. Generate a new one with openssl rand -base64 32.` }), 'unusable'],
  ['wrong_length', (s) => ({ title: `${s.what} is the wrong length`, fix: `${s.env} must decode to exactly 32 bytes. Generate a new one with openssl rand -base64 32.` }), 'unusable'],
  ['weak', (s) => ({ title: `${s.what} is not random`, fix: `${s.env} is one repeated byte. Generate a real one with openssl rand -base64 32.` }), 'unusable'],
  ['not_dedicated', (s) => ({ title: `${s.what} is shared with another credential`, fix: `${s.env} must be its own key, not the session secret or the admin password. Generate a new one.` }), 'shared'],
  ['is_example', (s) => ({ title: `${s.what} is an example value`, fix: `${s.env} equals a value from the example env file. Generate a new one.` }), 'shared'],
];

function buildEntries() {
  const out = {};
  for (const [slot, s] of Object.entries(KEY_SLOTS)) {
    for (const [problem, text, group] of KEY_PROBLEMS) {
      const anchor = slot === 'master_key_next'
        ? ANCHORS.next_key
        : group === 'missing' ? ANCHORS.key_missing : group === 'unusable' ? ANCHORS.key_unusable : ANCHORS.key_shared;
      out[`${slot}_${problem}`] = { ...text(s), runbook: link(anchor) };
    }
  }
  out.key_not_loaded = {
    title: 'A stored value was encrypted with a key this server does not have',
    fix: 'Put the earlier master key back as GATETEST_SECRETS_MASTER_KEY (or the rotation key), then restart the service.',
    runbook: link(ANCHORS.key_not_loaded),
  };
  out.decrypt_failed = {
    title: 'A stored value could not be decrypted',
    fix: 'The master key does not match the stored data, or a row was changed. Restore the key the values were saved with. Nothing was shown.',
    runbook: link(ANCHORS.decrypt_failed),
  };
  out.database_url_missing = {
    title: 'The database is not configured',
    fix: 'Set DATABASE_URL in the box env file, then restart the service.',
    runbook: link(ANCHORS.database_url_missing),
  };
  out.database_unavailable = {
    title: 'The database did not answer',
    fix: 'Check that the database is up and DATABASE_URL is right, then reload. The detail after the code says what it reported.',
    runbook: link(ANCHORS.database_unavailable),
  };
  out.database_error = { ...out.database_unavailable };
  out.audit_unavailable = {
    title: 'The audit trail could not be written, so the change was refused',
    fix: 'Nothing was changed. Check the database, then try again.',
    runbook: link(ANCHORS.audit_unavailable),
  };
  out.audit_unavailable_rollback_failed = {
    title: 'The audit trail could not be written and the change could not be undone',
    fix: 'The named secret may have changed without an audit row. Check it in the panel and review the audit log before you go on.',
    runbook: link(ANCHORS.audit_unavailable),
  };
  out.store_unavailable = {
    title: 'The secrets store is not available',
    fix: 'The server did not say why. Check the service log, then reload.',
    runbook: link(ANCHORS.other),
  };
  return out;
}

const REASONS = Object.freeze(buildEntries());

/**
 * `database_unavailable: connection refused` carries a detail after a colon; the
 * code is the part before it. Any 5xx status code reads as http_5xx.
 */
function codeOf(raw) {
  const code = typeof raw === 'string' ? raw.split(':')[0].trim() : '';
  return /^http_5\d\d$/.test(code) ? 'http_5xx' : code;
}

/**
 * @param {unknown} raw  a storeError / reason code, possibly with a ": detail" tail
 * @returns {{ code:string, known:boolean, title:string, fix:string, runbook:string, detail?:string }}
 */
function reasonFor(raw) {
  const code = codeOf(raw);
  const detail = typeof raw === 'string' && raw.includes(':') ? raw.slice(raw.indexOf(':') + 1).trim().slice(0, 120) : '';
  if (code && Object.prototype.hasOwnProperty.call(REASONS, code)) {
    return { code, known: true, ...REASONS[code], ...(detail ? { detail } : {}) };
  }
  return {
    code: code || 'unknown',
    known: false,
    title: code ? `The secrets store is not ready (code ${code})` : 'The secrets store is not ready (the server gave no code)',
    fix: 'This code has no plain-words description yet. Check the service log and the runbook, then reload.',
    runbook: link(ANCHORS.other),
  };
}

/** One sentence for a tooltip or a line of text: the title, then what fixes it. */
function reasonLine(raw) {
  const r = reasonFor(raw);
  return `${r.title}. ${r.fix}`;
}

/**
 * Why one control is disabled, when it is, in words. Null when it is enabled.
 * Store problems come from reasonFor; the rest are about the row.
 *
 * @param {'set'|'reveal'|'delete'|'verify'|'add'|'apply'} control
 * @param {{ storeReady:boolean, storeError?:string|null, inStore?:boolean, state?:string, busy?:boolean }} ctx
 * @returns {{ title:string, fix:string, runbook?:string, code?:string } | null}
 */
function controlReason(control, ctx) {
  if (control === 'verify') {
    // Verify never needs the store (it probes the running value), so it is
    // not gated on storeReady: only "there is no usable value" disables it.
    return ctx.state === 'set' ? null : { title: 'No value is set, so there is nothing to verify', fix: 'Set a value first.' };
  }
  if (!ctx.storeReady) {
    const r = reasonFor(ctx.storeError);
    return { title: r.title, fix: r.fix, runbook: r.runbook, code: r.code };
  }
  if ((control === 'reveal' || control === 'delete') && !ctx.inStore) {
    return {
      title: `Not in the store, so there is nothing to ${control} here`,
      fix: 'Use Adopt from env to bring it into the store without retyping, or Set to type it.',
    };
  }
  return null;
}

module.exports = {
  RUNBOOK_FILE, REASONS, reasonFor, reasonLine, controlReason,
};
