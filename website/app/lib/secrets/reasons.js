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
 * The Tallrig pull (GT-F.96) adds a second family: the reason codes the box's
 * pull script writes into its status file (the one definition of the file is
 * ./tallrig-pull-contract.js), the per-name refusal codes, and the three ways
 * the panel's own "Pull now" request can fail. tests/admin-secrets-reasons.test.js
 * pins the list of pull codes.
 *
 * Each entry: { title, fix, runbook }. For a store code `runbook` is a heading
 * anchor in docs/ops/secrets-panel.md (the test checks the heading exists); for
 * a pull code it is docs/ops/tallrig-env-pull.md. Nothing here ever sees a
 * secret value.
 */

const RUNBOOK_FILE = 'docs/ops/secrets-panel.md';
const PULL_RUNBOOK_FILE = 'docs/ops/tallrig-env-pull.md';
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

const pull = (title, fix) => ({ title, fix, runbook: PULL_RUNBOOK_FILE });
const KEEPS = 'The box keeps the last good pull.';

/**
 * Why a pull did not land, as the status file's `reason` spells it. Plain
 * words for each; an unlisted code is shown honestly by reasonFor (kind 'pull').
 */
const PULL_REASONS = Object.freeze({
  tenant_mismatch: pull('Tallrig answered for a different tenant than this box expects', `${KEEPS} The platform key on this box belongs to another tenant. Mint a GateTest-tenant platform key in Tallrig, put it in TALLRIG_ENV_PULL_KEY, then Pull now.`),
  tenant_unverifiable: pull('Tallrig did not say which tenant the answer was for, so it was refused', `${KEEPS} Check that the box key is a tenant platform key, then Pull now. If it keeps happening, tell whoever runs Tallrig.`),
  empty_response: pull('Tallrig sent an empty list, so nothing was changed', `${KEEPS} An empty list would have removed every secret. Add the secrets in Tallrig, or check which tenant the key belongs to.`),
  http_401: pull('Tallrig refused the key on this box', `${KEEPS} TALLRIG_ENV_PULL_KEY is wrong, revoked or expired. Mint a new GateTest-tenant platform key in Tallrig, put it in the box env file, then Pull now.`),
  http_5xx: pull('Tallrig had an error of its own', `${KEEPS} Nothing is wrong on this box. The timer tries again by itself; Pull now retries straight away.`),
  network: pull('The box could not reach Tallrig', `${KEEPS} Check that the box can reach Tallrig over the network (DNS and outbound HTTPS), then Pull now.`),
  timeout: pull('Tallrig did not answer in time', `${KEEPS} It will try again on the next timer run. Pull now retries straight away.`),
  bad_json: pull('Tallrig answered with something the box could not read', `${KEEPS} This is a fault on the Tallrig side or something in between. Pull now to retry; if it repeats, tell whoever runs Tallrig.`),
  rate_limited: pull('Pulls are limited to one every 2 minutes', `${KEEPS} Wait two minutes before pressing Pull now again.`),
  would_drop_keys: pull('This pull would remove names the box has now, so it stopped', `${KEEPS} The names are listed below. If Tallrig is right to drop them, press Apply removals; otherwise put them back in Tallrig.`),
  status_missing: pull('No pull has been recorded on this box', 'The pull has not run yet, or it is not installed. Follow the setup steps below.'),
  status_schema_unknown: pull('The pull status file is from a different version', 'The pull script and this panel disagree about the file. Update both to the same release, then Pull now.'),
  status_unreadable: pull('The pull status file exists but cannot be read', 'The panel could not open or parse it, so it cannot say what the box holds. Check the file in the unit-env directory, then reload. Nothing was assumed.'),
  never_pulled: pull('No pull has ever succeeded on this box', 'Follow the setup steps below, then Pull now.'),
  last_pull_failed: pull('The last pull failed and the script did not say why', `${KEEPS} Look at the pull's log on the box for the cause, then Pull now.`),
  env_file_missing: pull('The status file says keys were pulled, but their env file is not on this box', 'The values Tallrig sent are not there to load. Pull now writes them again.'),
  pull_overdue: pull('No pull has been attempted for over 15 minutes', `${KEEPS} The pull timer may have stopped. On the box, check gatetest-env-pull.timer is active, then Pull now.`),
  unreadable_keys: pull('Some values in Tallrig could not be read, so their last good values were kept', 'The names are listed below. Re-enter those values in Tallrig, then Pull now.'),
  http_403: pull('Tallrig accepted the key but refused this request', `${KEEPS} The key lacks permission to read this tenant's secrets. Mint a GateTest-tenant platform key in Tallrig, put it in TALLRIG_ENV_PULL_KEY, then Pull now.`),
  http_429: pull('Tallrig is rate-limiting this key', `${KEEPS} Wait a few minutes; the timer retries by itself. Pressing Pull now repeatedly makes it worse.`),
  http_4xx: pull('Tallrig rejected the request', `${KEEPS} Check the box key and the platform URL, then Pull now. If it repeats, tell whoever runs Tallrig.`),
  bad_api_url: pull('The platform URL on this box is not a valid https address', `${KEEPS} Fix the platform URL in the box env file (https only), then Pull now.`),
  no_pull_key: pull('This box has no Tallrig pull key', 'Add TALLRIG_ENV_PULL_KEY to the box env file (setup steps below), then Pull now.'),
  env_file_unreadable: pull('The box could not read its current Tallrig env file', `${KEEPS} Check the file in the unit-env directory is readable by root, then Pull now.`),
  write_failed: pull('The box could not write the new env file', `${KEEPS} Check free disk space and permissions on the unit-env directory, then Pull now.`),
});

/** Why one name from Tallrig was not written to the env file. */
const REFUSED_REASONS = Object.freeze({
  reserved_name: pull('A reserved name: it may only be set in the box env file', 'Remove it from Tallrig, or set it in the box env file by hand.'),
  not_in_catalogue: pull('Not in GateTest\'s env catalogue, so the box did not write it', 'Add the name to GATETEST_TALLRIG_EXTRA_NAMES on the box, or remove it in Tallrig.'),
  invalid_name: pull('Not a valid environment variable name', 'Rename it in Tallrig to UPPER_SNAKE_CASE: capital letters, digits and underscores, starting with a letter.'),
  value_empty: pull('The value in Tallrig is empty', 'Enter a value in Tallrig, or delete the entry there.'),
  value_too_long: pull('The value in Tallrig is too long for the env file', 'Shorten it in Tallrig.'),
  bootstrap_name: pull('A name the box needs before it can pull (its key, the platform URL, or CRON_SECRET)', 'Keep it in the box env file only, and remove it from Tallrig.'),
  value_not_string: pull('The value in Tallrig is not text', 'Re-enter it in Tallrig as plain text.'),
  value_invalid_chars: pull('The value in Tallrig holds characters an env file cannot carry (for example a line break)', 'Remove them in Tallrig.'),
});

/** A name Tallrig sent whose value the box could not decrypt or read. The status file lists the name only. */
const UNREADABLE_REASON = pull('Tallrig sent this value but the box could not read it', 'The box did not write it. Re-enter the value in Tallrig, then Pull now.');

/** Why "Pull now" itself could not ask the box to pull. Never a pretend success. */
const REQUEST_REASONS = Object.freeze({
  pull_dir_missing: pull('The pull directory does not exist on this box', 'The pull is not installed here. Run the installer from the setup steps, then try again.'),
  pull_dir_not_writable: pull('The web service cannot write the pull request into the pull directory', 'Nothing was requested. Check that directory belongs to the service user (the same one the env file is written in), then try again.'),
  pull_request_failed: pull('The pull request could not be written', 'Nothing was requested. Check the disk and the service log, then try again.'),
});

const KIND_TABLES = {
  store: [REASONS],
  pull: [PULL_REASONS, REQUEST_REASONS, REFUSED_REASONS],
};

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
 * @param {'store'|'pull'} [kind]  which family of codes; decides the honest wording for an unknown one
 * @returns {{ code:string, known:boolean, title:string, fix:string, runbook:string, detail?:string }}
 */
function reasonFor(raw, kind = 'store') {
  const code = codeOf(raw);
  const detail = typeof raw === 'string' && raw.includes(':') ? raw.slice(raw.indexOf(':') + 1).trim().slice(0, 120) : '';
  const tables = KIND_TABLES[kind] || KIND_TABLES.store;
  const table = code ? tables.find((t) => Object.prototype.hasOwnProperty.call(t, code)) : null;
  if (table) return { code, known: true, ...table[code], ...(detail ? { detail } : {}) };
  if (kind === 'pull') {
    return {
      code: code || 'unknown',
      known: false,
      title: code ? `The Tallrig pull reported a problem (code ${code})` : 'The Tallrig pull reported a problem (it gave no code)',
      fix: 'This code has no plain-words description yet. Look at the pull\'s log on the box and the runbook, then Pull now.',
      runbook: PULL_RUNBOOK_FILE,
    };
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
function reasonLine(raw, kind = 'store') {
  const r = reasonFor(raw, kind);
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
  RUNBOOK_FILE, PULL_RUNBOOK_FILE, REASONS, PULL_REASONS, REFUSED_REASONS, REQUEST_REASONS, UNREADABLE_REASON,
  reasonFor, reasonLine, controlReason,
};
