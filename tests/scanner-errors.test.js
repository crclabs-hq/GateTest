'use strict';
/**
 * Onboarding PR 3 (docs/onboarding-audit/05-synthesis.md §3 Errors, §7):
 * every free-scan error is one sentence, one next step and its code; raw
 * JSON never reaches the visitor; no error claims someone was paged.
 *
 * website/app/lib/scan-error.js is the one definition; the stream route
 * classifies a failed repository read with it, the page renders it.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const lib = require('../website/app/lib/scan-error.js');

const ROUTE = 'website/app/api/playground/scan/stream/route.ts';
const PAGE = 'website/app/playground/page.tsx';

describe('the vocabulary', () => {
  const codes = Object.keys(lib.SCAN_ERRORS);

  it('holds the four codes the audit names, plus the ones the page needs', () => {
    for (const c of ['private-or-missing', 'host-credential', 'rate-limit', 'timeout']) assert.ok(codes.includes(c), c);
    assert.ok(codes.includes(lib.FALLBACK_CODE));
  });

  it('every code renders exactly one sentence: no braces, no paging claim, ends with a full stop', () => {
    for (const c of codes) {
      const { sentence } = lib.scanErrorView(c);
      assert.doesNotMatch(sentence, /[{}]/, `${c}: ${sentence}`);
      assert.doesNotMatch(sentence, /\bpaged\b|\bnotified\b|\balerted\b|our team|on-call|engineers? (?:have|has) been/i, `${c} claims someone was told`);
      assert.match(sentence, /\.$/, `${c} ends with a full stop`);
      assert.equal((sentence.match(/[.!?](?:\s|$)/g) || []).length, 1, `${c} is one sentence: ${sentence}`);
    }
  });

  it('the audit\'s own sentences are the ones shown', () => {
    assert.match(lib.scanErrorView('private-or-missing').sentence, /private repos need the GitHub App, or run it locally\.$/);
    assert.match(lib.scanErrorView('host-credential').sentence, /^Our git-host read failed, not your repository/);
    assert.match(lib.scanErrorView('timeout').sentence, /nothing was scored\.$/);
  });

  it('every code that is not about the input offers the local command as the next step', () => {
    for (const c of codes) {
      const v = lib.scanErrorView(c);
      if (c === 'bad-url' || c.startsWith('share-')) continue;
      assert.equal(v.local, true, c);
    }
  });

  it('glyphs are StateGlyph states: failed when something broke, not checked when nothing was read', () => {
    const glyphs = new Set(codes.map((c) => lib.scanErrorView(c).glyph));
    for (const g of glyphs) assert.ok(['failed', 'notChecked'].includes(g), g);
    assert.equal(lib.scanErrorView('host-credential').glyph, 'failed');
    assert.equal(lib.scanErrorView('private-or-missing').glyph, 'notChecked');
  });
});

describe('rate-limit gives a retry time, or says none was given', () => {
  it('positive: an ISO retryAt renders as HH:MM UTC', () => {
    assert.match(lib.scanErrorView('rate-limit', { retryAt: '2026-10-15T10:00:00Z' }).sentence, /retry after 10:00 UTC\.$/);
  });
  it('control: no retryAt, or one that does not parse, never invents a time', () => {
    for (const r of [undefined, '', 'soon', 42]) {
      assert.match(lib.scanErrorView('rate-limit', { retryAt: r }).sentence, /the host gave no retry time\.$/);
    }
  });
  it('HTTP 429 with Retry-After converts seconds to a time', () => {
    const now = Date.UTC(2026, 9, 15, 9, 30, 0);
    assert.match(lib.scanErrorFromHttp(429, { retryAfter: '1800', now }).sentence, /retry after 10:00 UTC/);
    assert.match(lib.scanErrorFromHttp(429, { retryAfter: null, now }).sentence, /no retry time/);
  });
});

describe('reading an event: only the code is trusted, never the text', () => {
  it('a known code renders its sentence, whatever text came with it', () => {
    const v = lib.scanErrorFromEvent({ code: 'host-credential', error: '{"raw":"GateTest\'s git-host credential was rejected (401)"}' });
    assert.equal(v.code, 'host-credential');
    assert.equal(v.sentence, lib.scanErrorView('host-credential').sentence);
  });
  it('control: a legacy payload, a raw JSON string, a proxy page and garbage all render scan-failed, with no brace', () => {
    for (const d of [{ error: 'Cannot access o/r (boom)' }, '{"error":"x"}', '<html>502</html>', null, 7, { code: 'made-up' }, { code: '__proto__' }]) {
      const v = lib.scanErrorFromEvent(d);
      assert.equal(v.code, 'scan-failed', JSON.stringify(d));
      assert.doesNotMatch(v.sentence, /[{}<]/);
    }
  });
  it('HTTP statuses map: 400 bad-url, 504 timeout, anything else scan-failed', () => {
    assert.equal(lib.scanErrorFromHttp(400).code, 'bad-url');
    assert.equal(lib.scanErrorFromHttp(504).code, 'timeout');
    assert.equal(lib.scanErrorFromHttp(500).code, 'scan-failed');
    assert.equal(lib.scanErrorFromHttp(502).code, 'scan-failed');
  });
});

describe('classifyRepoReadFailure: the anonymous answer decides', () => {
  // Composed exactly as lib/gluecron-client.ts `treeUnreadable` composes them:
  // "<credentialed GitHub>; fallback <Gluecron>; <public archive>; anonymous
  // tree read: <anonymous tree API>". The phrases come from
  // describeGithubTreeFailure (gluecron-client.ts) and archiveSnapshot
  // (lib/repo-snapshot.js); the last test pins that they still exist there.
  const CRED_401 = "GateTest's git-host credential was rejected (401 Bad credentials) — this is our configuration, not your repository";
  const GLUE = 'git host returned 404';
  const compose = (archive, anon) => `Could not read the file tree for acme/app: ${CRED_401}; fallback ${GLUE}; ${archive}; anonymous tree read: ${anon}`;
  const ARCHIVE_404 = 'public archive for acme/app@HEAD not found (404) — the repository is private, does not exist, or the ref is wrong';
  const ARCHIVE_502 = 'public archive for acme/app@HEAD unavailable (HTTP 502)';
  const ANON_404 = "GitHub returned 404 — the repository does not exist, is private, or GateTest's credential cannot see it";
  const ANON_403 = "GitHub refused the request (403) — GateTest's credential lacks access or the API rate limit is exhausted";
  const ANON_502 = 'GitHub is returning 502 — upstream outage, not a problem with your repository';

  it('a private or missing repository is private-or-missing even though our own credential was also refused', () => {
    assert.equal(lib.classifyRepoReadFailure(compose(ARCHIVE_404, ANON_404)), 'private-or-missing');
  });
  it('control: our credential refused and the public reads down is host-credential, never blamed on the repository', () => {
    assert.equal(lib.classifyRepoReadFailure(compose(ARCHIVE_502, ANON_502)), 'host-credential');
  });
  it('control: Gluecron\'s "returned 404" for a GitHub repository is not read as "missing"', () => {
    assert.equal(lib.classifyRepoReadFailure(compose(ARCHIVE_502, ANON_502)), 'host-credential');
    assert.match(compose(ARCHIVE_502, ANON_502), /returned 404/);
  });
  it('the anonymous read rate-limited is rate-limit', () => {
    assert.equal(lib.classifyRepoReadFailure(compose(ARCHIVE_502, ANON_403)), 'rate-limit');
  });
  it('control: a credentialed rate-limit line alone (no anonymous rung) is not rate-limit', () => {
    assert.equal(lib.classifyRepoReadFailure(`Could not read the file tree for acme/app: ${ANON_403}; fallback ${GLUE}; ${ARCHIVE_502}`), 'host-credential');
  });
  it('a timed-out read is timeout', () => {
    assert.equal(lib.classifyRepoReadFailure('Could not read the file tree for acme/app: GitHub API unreachable (This operation was aborted); fallback git host unreachable (aborted)'), 'timeout');
  });
  it('anything unreadable is host-credential (our read failed), never the visitor\'s fault', () => {
    for (const m of ['', undefined, 'boom', null]) assert.equal(lib.classifyRepoReadFailure(m), 'host-credential');
  });
  it('the phrases it keys on still exist where the messages are made (drift tripwire)', () => {
    const client = read('website/app/lib/gluecron-client.ts');
    const snap = read('website/app/lib/repo-snapshot.js');
    assert.match(snap, /public archive for \$\{owner\}\/\$\{repo\}@\$\{ref\} not found \(404\) — the repository is private/);
    assert.match(client, /anonymous tree read: \$\{anonMsg\}/);
    assert.match(client, /the API rate limit is exhausted/);
  });
});

describe('the route and the page use it', () => {
  it('the stream route sends codes from the one definition, never a raw cause', () => {
    const src = read(ROUTE);
    assert.match(src, /require\("@\/app\/lib\/scan-error"\)/);
    assert.match(src, /scanErrorEvent\(scanError\.classifyRepoReadFailure\(cause\)\)/);
    assert.doesNotMatch(src, /send\("error", \{ error: `Cannot access/);
    assert.doesNotMatch(src, /send\("error", \{ error: err instanceof Error \? err\.message/);
  });
  it('the page renders errors by code, under role="alert", and never prints an error\'s own message', () => {
    const page = read(PAGE);
    assert.match(page, /scanErrorFromEvent\(data\)/);
    assert.doesNotMatch(page, /setError\(msg\)|setError\(body\.error/);
    const panel = read('website/app/playground/_components/ScanErrorPanel.tsx');
    assert.match(panel, /role="alert"/);
    assert.match(panel, /code: \{view\.code\}/);
    assert.match(panel, /CommandBlock command=\{CLI_QUICK_COMMAND\}/);
  });
});
