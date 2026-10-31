'use strict';
/**
 * Tallrig as the source of truth in /admin/secrets (GT-F.96): the status
 * reader, the listing's `source` block and per-row `origin`, the "Pull now"
 * request file, and the panel wiring. Fixtures are real files in a temp dir;
 * the fs is injected only where a failure has to be forced (root can write
 * anywhere, so permissions cannot be tested by chmod). Every guard has a
 * control: the rule's real input, and the nearby input that must stay quiet.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const read = (f) => fs.readFileSync(f, 'utf8');
const src = require(path.join(WEB, 'app', 'lib', 'secrets', 'tallrig-source.js'));
const contract = require(path.join(WEB, 'app', 'lib', 'secrets', 'tallrig-pull-contract.js'));
const { fingerprint } = require(path.join(WEB, 'app', 'lib', 'secrets', 'crypto.js'));
const logic = require(path.join(WEB, 'app', 'admin', 'secrets', 'source-logic.js'));

const KNOWN_VALUE = 'sk_live_KNOWN_FIXTURE_VALUE_9f3a7c';
const SITE = 'https://platform.example.test';
const ISO = '2026-10-28T10:00:00.000Z';
// A fresh status is judged against the real clock (parseStatus, STALE_AFTER_MS), so the
// fixture that must read fresh is stamped at load time; a fixed date went stale 15 minutes after it.
const FRESH = new Date().toISOString();

/** A unit-env directory with the files a pull would leave. */
function box({ status, envFile = true, raw } = {}) {
  const dir = makeTempDir('gt-tallrig-src-');
  const env = { GATETEST_UNIT_ENV_DIR: dir };
  if (raw !== undefined) fs.writeFileSync(contract.statusFilePath(env), raw);
  else if (status) fs.writeFileSync(contract.statusFilePath(env), JSON.stringify(status));
  if (envFile) fs.writeFileSync(contract.envFilePath(env), `STRIPE_SECRET_KEY=${KNOWN_VALUE}\nOTHER_NAME=zzz\n`);
  return { dir, env };
}

const good = (over = {}) => ({
  schema: 1, state: 'fresh', pulledAt: FRESH, lastAttemptAt: FRESH, tenant: 'gatetest',
  keys: [{ name: 'STRIPE_SECRET_KEY', fingerprint: fingerprint(KNOWN_VALUE) }, { name: 'OTHER_NAME', fingerprint: fingerprint('zzz') }],
  unreadable: [], refused: [], ...over,
});

describe('the status file: absent and malformed read as "never", never as fresh', () => {
  it('absent -> never, status_missing, with the setup runbook', () => {
    const { env } = box({ envFile: false });
    const s = src.buildSource({ env, siteUrl: SITE });
    assert.equal(s.state, 'never');
    assert.equal(s.reason.code, 'status_missing');
    assert.equal(s.runbook, 'docs/ops/tallrig-env-pull.md');
    assert.deepEqual(s.counts, { live: 0, unreadable: 0, refused: 0 });
  });

  it('not JSON -> never, status_unreadable', () => {
    const { env } = box({ raw: '{ truncated', envFile: true });
    const s = src.buildSource({ env, siteUrl: SITE });
    assert.equal(s.state, 'never');
    assert.equal(s.reason.code, 'status_unreadable');
  });

  it('a newer schema or a non-object -> never (status_schema_unknown / status_missing)', () => {
    assert.equal(src.buildSource({ env: box({ status: good({ schema: 2 }) }).env, siteUrl: SITE }).reason.code, 'status_schema_unknown');
    assert.equal(src.buildSource({ env: box({ raw: '"fresh"' }).env, siteUrl: SITE }).state, 'never');
  });

  it('an unreadable path (a directory where the file should be) is never, status_unreadable', () => {
    const dir = makeTempDir('gt-tallrig-src-');
    const env = { GATETEST_UNIT_ENV_DIR: dir };
    fs.mkdirSync(contract.statusFilePath(env));
    assert.equal(src.buildSource({ env, siteUrl: SITE }).reason.code, 'status_unreadable');
  });

  it('CONTROL: a good fresh file is fresh with no reason', () => {
    const s = src.buildSource({ env: box({ status: good() }).env, siteUrl: SITE });
    assert.equal(s.state, 'fresh');
    assert.equal(s.reason, null);
    assert.equal(s.tenant, 'gatetest');
    assert.equal(s.counts.live, 2);
  });
});

describe('fresh, stale, never', () => {
  it('stale with a reason keeps the last good pull and says why in plain words', () => {
    const s = src.buildSource({ env: box({ status: good({ state: 'stale', reason: 'http_401', lastAttemptAt: '2026-10-28T11:00:00.000Z' }) }).env, siteUrl: SITE });
    assert.equal(s.state, 'stale');
    assert.equal(s.counts.live, 2, 'the last good pull is still live');
    assert.match(s.reason.title, /refused the key/);
    assert.match(s.reason.fix, /TALLRIG_ENV_PULL_KEY/);
    assert.notEqual(s.lastAttemptAt, s.pulledAt);
  });

  it('a stale status without a reason is last_pull_failed, never silent', () => {
    const s = src.buildSource({ env: box({ status: good({ state: 'stale' }) }).env, siteUrl: SITE });
    assert.equal(s.reason.code, 'last_pull_failed');
  });

  it('recorded as pulled but tallrig.env gone: stale, env_file_missing, nothing live', () => {
    const s = src.buildSource({ env: box({ status: good(), envFile: false }).env, siteUrl: SITE });
    assert.equal(s.state, 'stale');
    assert.equal(s.reason.code, 'env_file_missing');
    assert.equal(s.counts.live, 0);
  });

  it('a never status carries no keys even if the file lists some', () => {
    const s = src.buildSource({ env: box({ status: good({ state: 'never', reason: 'never_pulled' }) }).env, siteUrl: SITE });
    assert.equal(s.state, 'never');
    assert.deepEqual(s.keys, []);
  });

  it('a pull reason with a hostile or odd code is not echoed', () => {
    const s = src.buildSource({ env: box({ status: good({ state: 'stale', reason: '<script>alert(1)</script>' }) }).env, siteUrl: SITE });
    assert.equal(s.reason.known, false);
    assert.doesNotMatch(JSON.stringify(s.reason), /<script|alert/);
  });
});

describe('refused, unreadable and would-drop names', () => {
  const status = good({
    state: 'stale', reason: 'would_drop_keys',
    refused: [{ name: 'NOT_CATALOGUED', reason: 'not_in_catalogue' }, { name: 'PATH', reason: 'reserved_name' }, { name: 'ODD', reason: 'weird thing happened' }, { name: 'bad name!', reason: 'invalid_name' }],
    unreadable: ['BROKEN_ONE', 'not a name!'],
    wouldDrop: ['OLD_KEY'],
  });
  // The panel's contract file gains `wouldDrop` with the pull builder's change; code against it as `parsed.wouldDrop`.
  const withDrop = (raw) => ({ ...contract.parseStatus(raw), wouldDrop: raw && Array.isArray(raw.wouldDrop) ? raw.wouldDrop : [] });

  it('each refused name shows its plain reason; a malformed name is dropped; an unknown code is honest', () => {
    const s = src.buildSource({ env: box({ status }).env, siteUrl: SITE, parseStatus: withDrop });
    assert.deepEqual(s.refused.map((r) => r.name), ['NOT_CATALOGUED', 'PATH', 'ODD']);
    assert.match(s.refused[0].fix, /GATETEST_TALLRIG_EXTRA_NAMES/);
    assert.match(s.refused[1].title, /reserved/);
    assert.equal(s.refused[2].code, 'unknown');
    assert.deepEqual(s.unreadable.map((u) => u.name), ['BROKEN_ONE']);
    assert.match(s.unreadable[0].title, /could not read/);
    assert.equal(s.counts.refused, 3);
    assert.equal(s.counts.unreadable, 1);
  });

  it('would_drop_keys lists the names that would go (from parsed.wouldDrop; [] when absent)', () => {
    const s = src.buildSource({ env: box({ status }).env, siteUrl: SITE, parseStatus: withDrop });
    assert.deepEqual(s.wouldDrop, ['OLD_KEY']);
    assert.match(s.reason.title, /remove names/);
    // CONTROL: the same names on a stale source with another reason are not offered for removal.
    const other = src.buildSource({ env: box({ status: { ...status, reason: 'http_401' } }).env, siteUrl: SITE, parseStatus: withDrop });
    assert.deepEqual(other.wouldDrop, []);
    // Absent field -> [].
    assert.deepEqual(src.buildSource({ env: box({ status: good({ state: 'stale', reason: 'would_drop_keys' }) }).env, siteUrl: SITE }).wouldDrop, []);
  });

  it('through the real contract: wouldDrop is read once parseStatus carries it (skipped until it does)', (t) => {
    if (!contract.parseStatus({ schema: 1, state: 'stale', reason: 'would_drop_keys', wouldDrop: ['X'] }).wouldDrop) return t.skip('contract has no wouldDrop yet');
    assert.deepEqual(src.buildSource({ env: box({ status }).env, siteUrl: SITE }).wouldDrop, ['OLD_KEY']);
  });
});

describe('no value from a pull ever reaches the response', () => {
  const listing = {
    storeReady: false, storeError: 'master_key_missing', keyVersion: null, unitEnvPath: '/x/platform.env', applyState: { applied: true, lastAppliedAt: null },
    items: [{ name: 'STRIPE_SECRET_KEY', tier: 'required', why: '', state: 'set', source: 'env', shadowed: false, running: 'not_stored', liveness: 'unchecked', reserved: false }],
  };

  it('fixture status + fixture env file holding a known value: the body has names and fingerprints, not the value', () => {
    const { env } = box({ status: good() });
    assert.ok(read(contract.envFilePath(env)).includes(KNOWN_VALUE), 'control: the fixture env file holds the value');
    const body = src.withTallrigSource(listing, { env, runtimeEnv: { STRIPE_SECRET_KEY: KNOWN_VALUE }, appEnv: null, siteUrl: SITE });
    const json = JSON.stringify(body);
    assert.ok(!json.includes(KNOWN_VALUE), 'the response must not contain the value');
    assert.ok(!json.includes('zzz'));
    assert.ok(json.includes('STRIPE_SECRET_KEY') && json.includes(fingerprint(KNOWN_VALUE)), 'control: the name and fingerprint are there');
  });

  it('the status reader never opens tallrig.env (it only checks it exists)', () => {
    const opened = [];
    const spy = { ...fs, readFileSync: (f, ...a) => { opened.push(String(f)); return fs.readFileSync(f, ...a); } };
    const { env } = box({ status: good() });
    src.buildSource({ env, fs: spy, siteUrl: SITE });
    assert.deepEqual(opened, [contract.statusFilePath(env)]);
  });

  it('a malformed fingerprint (could be a leaked value) is not shown', () => {
    const { env } = box({ status: good({ keys: [{ name: 'A_KEY', fingerprint: KNOWN_VALUE }, { name: 'B_KEY', fingerprint: 'abcdef0123456789' }] }) });
    const s = src.buildSource({ env, siteUrl: SITE });
    assert.deepEqual(s.keys, [{ name: 'B_KEY', fingerprint: 'abcdef01' }]);
    assert.ok(!JSON.stringify(s).includes(KNOWN_VALUE));
  });
});

describe('where each row\'s live value comes from', () => {
  const row = (name, over = {}) => ({ name, tier: 'required', why: '', state: 'set', source: 'none', shadowed: false, running: 'not_stored', liveness: 'unchecked', reserved: false, ...over });
  const { env } = box({ status: good() });
  const source = src.buildSource({ env, siteUrl: SITE });

  it('tallrig (live and waiting), local override, env file, process, not set — and a Tallrig-only name is listed', () => {
    const items = [
      row('STRIPE_SECRET_KEY'), row('OTHER_NAME'), row('LOCAL_ONE', { source: 'store', fingerprint: 'aaaaaaaa' }),
      row('FILE_ONE'), row('PROC_ONE'), row('NOTHING'),
    ];
    const out = src.annotateItems(items, {
      source,
      runtimeEnv: { STRIPE_SECRET_KEY: KNOWN_VALUE, OTHER_NAME: 'different', PROC_ONE: 'p' },
      appEnv: new Map([['FILE_ONE', 'v']]),
    });
    const by = Object.fromEntries(out.map((i) => [i.name, i.origin]));
    assert.deepEqual(by.STRIPE_SECRET_KEY, { kind: 'tallrig', fingerprint: fingerprint(KNOWN_VALUE), live: true });
    assert.equal(by.OTHER_NAME.kind, 'tallrig');
    assert.equal(by.OTHER_NAME.live, false, 'runtime holds another value: waiting for the restart');
    assert.equal(by.LOCAL_ONE.kind, 'local-override');
    assert.equal(by.FILE_ONE.kind, 'env-file');
    assert.equal(by.PROC_ONE.kind, 'process');
    assert.equal(by.NOTHING.kind, 'none');
    const only = src.annotateItems([row('X')], { source, runtimeEnv: {}, appEnv: null }).map((i) => i.name);
    assert.deepEqual(only.sort(), ['OTHER_NAME', 'STRIPE_SECRET_KEY', 'X']);
  });

  it('a never source claims nothing for Tallrig and adds no rows', () => {
    const never = src.buildSource({ env: box({ envFile: false }).env, siteUrl: SITE });
    const out = src.annotateItems([row('STRIPE_SECRET_KEY')], { source: never, runtimeEnv: { STRIPE_SECRET_KEY: 'x' }, appEnv: null });
    assert.equal(out.length, 1);
    assert.equal(out[0].origin.kind, 'process');
  });
});

describe('the "Edit secrets in Tallrig" link', () => {
  it('is built from the platform site URL on Tallrig\'s tenant secrets page, never a typed host', () => {
    assert.equal(src.TALLRIG_SECRETS_PATH, '/dashboard/secrets');
    assert.equal(src.editUrl(SITE), `${SITE}/dashboard/secrets`);
    assert.equal(src.editUrl('not a url'), null);
    const code = read(path.join(WEB, 'app', 'lib', 'secrets', 'tallrig-source.js')).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(code, /https?:\/\//, 'no hostname literal');
    assert.doesNotMatch(code, /platform-secrets/);
  });

  it('the listing route passes PLATFORM_SITE_URL from platform-config', () => {
    const route = read(path.join(WEB, 'app', 'api', 'admin', 'secrets', 'route.ts'));
    assert.match(route, /import \{ PLATFORM_SITE_URL \} from "@\/app\/lib\/platform-config"/);
    assert.match(route, /withTallrigSource\(listing, \{[^}]*siteUrl: PLATFORM_SITE_URL/);
  });
});

describe('Pull now: the request file', () => {
  it('writes a timestamp atomically to the contract\'s request path and leaves no temp file', () => {
    const { dir, env } = box({ envFile: false });
    const r = src.requestPull({ env, now: Date.parse(ISO) });
    assert.deepEqual(r, { ok: true, requestedAt: ISO });
    assert.equal(read(contract.pullRequestPath(env)).trim(), ISO);
    assert.deepEqual(fs.readdirSync(dir), ['.pull-request']);
    assert.equal(src.buildSource({ env, siteUrl: SITE }).pullRequestedAt !== null, true);
  });

  it('Apply removals writes exactly "allow-drop"; a plain pull never does', () => {
    const { env } = box({ envFile: false });
    assert.equal(src.requestPull({ env, allowDrop: true }).ok, true);
    assert.equal(read(contract.pullRequestPath(env)), 'allow-drop');
    src.requestPull({ env, now: Date.parse(ISO) });
    assert.notEqual(read(contract.pullRequestPath(env)), 'allow-drop');
    src.requestPull({ env, allowDrop: 'yes' });
    assert.notEqual(read(contract.pullRequestPath(env)), 'allow-drop', 'only boolean true allows removal');
  });

  it('a missing directory is an honest error, not a success', () => {
    const env = { GATETEST_UNIT_ENV_DIR: path.join(makeTempDir('gt-tallrig-src-'), 'nope') };
    assert.deepEqual(src.requestPull({ env }), { ok: false, reason: 'pull_dir_missing' });
  });

  it('an unwritable directory is an honest error and the temp file is removed', () => {
    const { env } = box({ envFile: false });
    const denied = Object.assign(new Error('x'), { code: 'EACCES' });
    assert.deepEqual(src.requestPull({ env, fs: { ...fs, accessSync: () => { throw denied; } } }), { ok: false, reason: 'pull_dir_not_writable' });
    const unlinked = [];
    const ro = { ...fs, writeFileSync: () => { throw Object.assign(new Error('x'), { code: 'EROFS' }); }, unlinkSync: (f) => unlinked.push(f) };
    assert.deepEqual(src.requestPull({ env, fs: ro }), { ok: false, reason: 'pull_dir_not_writable' });
    assert.equal(unlinked.length, 1);
    const odd = { ...fs, renameSync: () => { throw Object.assign(new Error('x'), { code: 'EIO' }); } };
    assert.deepEqual(src.requestPull({ env, fs: odd }), { ok: false, reason: 'pull_request_failed' });
    assert.equal(fs.existsSync(contract.pullRequestPath(env)), false, 'nothing was requested');
  });

  it('a request newer than the last attempt reads as waiting; an older one does not', () => {
    assert.equal(logic.pullWaiting({ pullRequestedAt: '2026-10-28T10:05:00Z', lastAttemptAt: ISO }), true);
    assert.equal(logic.pullWaiting({ pullRequestedAt: '2026-10-28T09:00:00Z', lastAttemptAt: ISO }), false);
    assert.equal(logic.pullWaiting({ pullRequestedAt: ISO, lastAttemptAt: null }), true);
    assert.equal(logic.pullWaiting({ pullRequestedAt: null, lastAttemptAt: ISO }), false);
  });
});

describe('the pull route is guarded like the other mutating routes', () => {
  const route = read(path.join(WEB, 'app', 'api', 'admin', 'secrets', 'pull', 'route.ts'));
  it('admin + same-origin + step-up first; 202 on a request, 503 with the reason when it cannot be written', () => {
    assert.match(route, /export async function POST\(req: NextRequest\) \{\s*\n\s*const refused = await requireAdminAsync\(req, \{ mutating: true, fresh: true \}\);\s*\n\s*if \(refused\) return refused;/);
    assert.match(route, /requestPull\(\{ env: process\.env, allowDrop \}\)/);
    assert.match(route, /allowDrop = \(\(await req\.json\(\)\) as \{ allowDrop\?: unknown \}\)\.allowDrop === true/);
    assert.match(route, /if \(!result\.ok\) return noStoreJson\(\{ error: "pull_not_requested", reason: result\.reason \}, 503\)/);
    assert.match(route, /requested: true, requestedAt: result\.requestedAt \}, 202\)/);
    assert.doesNotMatch(route.replace(/\/\*[\s\S]*?\*\//g, ''), /NextResponse\.json|console\./);
  });
});

describe('the card, in plain words', () => {
  it('three states with three marks: fresh pass, stale half-filled, never hollow grey', () => {
    assert.deepEqual([logic.stateView({ state: 'fresh' }).kind, logic.stateView({ state: 'stale' }).kind, logic.stateView({ state: 'never' }).kind], ['pass', 'medium', 'notrun']);
    assert.equal(logic.stateView(undefined).state, 'never');
    assert.equal(logic.stateView({ state: 'bogus' }).state, 'never');
    assert.match(logic.stateView({ state: 'never' }).badge, /Not set up/);
    assert.match(logic.stateView({ state: 'stale' }).badge, /keeping the last good pull/);
  });

  it('only never shows the setup steps, and they name TALLRIG_ENV_PULL_KEY', () => {
    const base = { counts: { live: 0, unreadable: 0, refused: 0 }, pulledAt: null, lastAttemptAt: null, tenant: null };
    assert.equal(logic.sourceView({ ...base, state: 'never' }, Date.now()).showSetup, true);
    assert.equal(logic.sourceView({ ...base, state: 'fresh' }, Date.now()).showSetup, false);
    assert.equal(logic.sourceView({ ...base, state: 'stale' }, Date.now()).showSetup, false);
    assert.equal(logic.SETUP_STEPS.length, 3);
    assert.match(logic.SETUP_STEPS.join(' '), /TALLRIG_ENV_PULL_KEY/);
    assert.doesNotMatch(logic.SETUP_STEPS.join(' '), /TALLRIG_API_KEY/);
  });

  it('counts, times and tenant are said plainly; a missing time is "never"', () => {
    const v = logic.sourceView({ state: 'fresh', counts: { live: 1, unreadable: 2, refused: 3 }, pulledAt: ISO, lastAttemptAt: null, tenant: null }, Date.parse(ISO) + 180000);
    assert.equal(v.countsText, '1 live key · 2 unreadable · 3 refused');
    assert.equal(v.pulledText, '3m ago');
    assert.equal(v.attemptText, 'never');
    assert.equal(v.tenantText, 'not reported');
  });

  it('removals are offered only for a stale source stopped for would_drop_keys', () => {
    const base = { counts: { live: 0, unreadable: 0, refused: 0 }, wouldDrop: ['OLD'] };
    assert.deepEqual(logic.sourceView({ ...base, state: 'stale', reason: { code: 'would_drop_keys' } }).removals, ['OLD']);
    assert.deepEqual(logic.sourceView({ ...base, state: 'stale', reason: { code: 'http_401' } }).removals, []);
    assert.deepEqual(logic.sourceView({ ...base, state: 'fresh', reason: null }).removals, []);
  });

  it('row origins in words; a never source calls the local store a store, not an override', () => {
    assert.equal(logic.originView({ kind: 'tallrig', fingerprint: 'abcdef01', live: true }, 'fresh').detail, 'in the running process');
    assert.equal(logic.originView({ kind: 'tallrig', fingerprint: 'abcdef01', live: false }, 'fresh').detail, 'waiting for the restart');
    assert.match(logic.originView({ kind: 'local-override' }, 'fresh').label, /Local override \(platform\.env\)/);
    assert.match(logic.originView({ kind: 'local-override' }, 'never').label, /Local store/);
    assert.match(logic.originView({ kind: 'env-file' }, 'fresh').label, /\.env\.local/);
    assert.equal(logic.originView({ kind: 'none' }, 'fresh').label, 'Not set');
    assert.equal(logic.originView(undefined, 'fresh').label, '', 'an older server sends no origin: the old label is used');
  });
});

describe('local controls: hidden behind the break-glass disclosure while Tallrig is the source', () => {
  it('fresh and stale hide them; never, absent or unknown leave them as they are', () => {
    assert.equal(logic.localControlsHidden({ state: 'fresh' }), true);
    assert.equal(logic.localControlsHidden({ state: 'stale' }), true);
    assert.equal(logic.localControlsHidden({ state: 'never' }), false);
    assert.equal(logic.localControlsHidden(undefined), false);
    assert.equal(logic.localControlsHidden({ state: 'bogus' }), false);
  });

  it('the warning is the one line, and the components wire it', () => {
    assert.equal(logic.LOCAL_OVERRIDE_WARNING, 'Tallrig is the source of truth; a local value overrides it until removed.');
    const dir = path.join(WEB, 'app', 'admin', 'secrets');
    const card = read(path.join(dir, 'TallrigSourceCard.tsx'));
    for (const text of ['Edit secrets in Tallrig', 'Pull now', 'Apply removals', 'Local break-glass override', 'aria-expanded']) assert.ok(card.includes(text), text);
    const panel = read(path.join(dir, 'SecretsPanel.tsx'));
    assert.match(panel, /const localOpen = !localControlsHidden\(source\) \|\| showLocal;/);
    assert.match(panel, /\{localOpen \? \(\s*<>\s*<button[\s\S]*?Add custom secret/);
    assert.match(panel, /localOpen=\{localOpen\}/);
    const table = read(path.join(dir, 'SecretsTable.tsx'));
    const setAt = table.indexOf('onClick={onSet}');
    const gateAt = table.indexOf('{localOpen ? (');
    assert.ok(gateAt > 0 && setAt > gateAt, 'Set sits inside the localOpen gate');
    assert.ok(table.indexOf('onClick={onVerify}') < gateAt, 'Verify stays outside it: it probes, it does not edit the vault');
    assert.ok(table.indexOf('onClick={onDelete}') > gateAt && table.indexOf('onClick={onReveal}') > gateAt);
  });

  it('every disabled control carries its plain-words reason, and the store card names the real cause', () => {
    const table = read(path.join(WEB, 'app', 'admin', 'secrets', 'SecretsTable.tsx'));
    for (const c of ['set', 'verify', 'reveal', 'delete']) assert.ok(table.includes(`controlReason("${c}", ctx)`), c);
    assert.equal((table.match(/title=\{\w+Why \|\| undefined\}/g) || []).length, 4);
    const header = read(path.join(WEB, 'app', 'admin', 'secrets', 'PanelHeader.tsx'));
    assert.doesNotMatch(header, /Master key not configured/, 'the bug: any not-ready cause was called a master key problem');
    assert.match(header, /reasonFor\(storeError\)/);
    assert.match(header, /<StoreProblem storeError=\{data\.storeError\}/);
  });

  it('messageFor words a store_unavailable answer from its reason', () => {
    const errors = read(path.join(WEB, 'app', 'admin', 'secrets', 'errors.ts'));
    assert.match(errors, /err\.code === "store_unavailable" && err\.reason\) return reasonLine\(err\.reason\)/);
    assert.match(errors, /err\.code === "pull_not_requested"/);
  });
});
