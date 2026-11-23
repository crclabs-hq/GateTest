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
    assert.match(lib.scanErrorView('host-credential').sentence, /^We could not read this repository just now/);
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

describe('rate-limit says when to try again, or that no time was given', () => {
  const now = Date.UTC(2026, 9, 15, 9, 30, 0);
  it('positive: a retryAt renders as a wait in seconds or minutes, a clock time past 90 minutes', () => {
    assert.match(lib.scanErrorView('rate-limit', { retryAt: '2026-10-15T09:30:10Z', now }).sentence, /try again in 10 seconds\.$/);
    assert.match(lib.scanErrorView('rate-limit', { retryAt: '2026-10-15T09:31:00Z', now }).sentence, /try again in 60 seconds\.$/);
    assert.match(lib.scanErrorView('rate-limit', { retryAt: '2026-10-15T10:00:00Z', now }).sentence, /try again in 30 minutes\.$/);
    assert.match(lib.scanErrorView('rate-limit', { retryAt: '2026-10-15T14:00:00Z', now }).sentence, /try again after 14:00 UTC\.$/);
    assert.match(lib.scanErrorView('rate-limit', { retryAt: '2026-10-15T09:00:00Z', now }).sentence, /try again now\.$/);
  });
  it('control: no retryAt, or one that does not parse, never invents a number', () => {
    for (const r of [undefined, '', 'soon', 42]) {
      assert.match(lib.scanErrorView('rate-limit', { retryAt: r }).sentence, /try again in a few minutes\.$/);
    }
  });
  it('HTTP 429 from the host (code rate-limit) with Retry-After converts seconds to a wait', () => {
    assert.match(lib.scanErrorFromHttp(429, { code: 'rate-limit', retryAfter: '1800', now }).sentence, /try again in 30 minutes/);
    assert.match(lib.scanErrorFromHttp(429, { code: 'rate-limit', retryAfter: null, now }).sentence, /a few minutes/);
  });
  it('OUR per-visitor limiter (wire code free_scan_limited, view visitor-limit) says so, with the window and the wait, and never blames the git host', () => {
    const v = lib.scanErrorFromHttp(429, { code: 'free_scan_limited', windowSeconds: 10, retryAfter: '7', now });
    assert.equal(v.code, 'visitor-limit');
    assert.equal(v.sentence, 'You can run one free scan every 10 seconds; try again in 7 seconds.');
    assert.doesNotMatch(v.sentence, /git host|GitHub/);
    // No usable window is not guessed.
    assert.match(lib.scanErrorFromHttp(429, { code: 'free_scan_limited', windowSeconds: 'x', retryAfter: '7', now }).sentence, /every few seconds; try again in 7 seconds\./);
  });
  it('CONTROL: one wire code per meaning: the retired visitor-limit is not read as our limiter', () => {
    assert.equal(lib.scanErrorFromHttp(429, { code: 'visitor-limit', now }).code, 'scan-failed');
  });
  it('CONTROL: the host\'s limit never claims the per-visitor window, and says "the git host" (host-neutral)', () => {
    const h = lib.scanErrorFromHttp(429, { code: 'rate-limit', retryAfter: '30', now });
    assert.equal(h.code, 'rate-limit');
    assert.match(h.sentence, /^The git host is limiting how fast we can read repositories/);
    assert.doesNotMatch(h.sentence, /GitHub|one free scan/);
  });
  it('a 429 carrying neither code (a proxy\'s) names no cause: scan-failed', () => {
    assert.equal(lib.scanErrorFromHttp(429, { retryAfter: '5', now }).code, 'scan-failed');
    assert.equal(lib.scanErrorFromHttp(429, { code: 'made-up', now }).code, 'scan-failed');
  });
  it('the playground routes answer 429 with the closed free_scan_limited code and the window', () => {
    for (const f of ['website/app/api/playground/scan/route.ts', 'website/app/api/playground/scan/stream/route.ts']) {
      assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', f), 'utf8'), /visitorLimitBody\(\)/, f);
    }
    const body = require('fs').readFileSync(require('path').join(__dirname, '..', 'website/app/api/playground/limit-body.ts'), 'utf8');
    assert.match(body, /code: "free_scan_limited"/);
    assert.match(body, /windowSeconds: Math\.round\(FREE_SUITE_RATE_LIMIT_MS \/ 1000\)/);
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
  it('HTTP 403 and 404 are a private or missing repository, 413 is too large', () => {
    assert.equal(lib.scanErrorFromHttp(403).code, 'private-or-missing');
    assert.equal(lib.scanErrorFromHttp(404).code, 'repo-not-found');
    assert.equal(lib.scanErrorFromHttp(413).code, 'too-large');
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
    assert.doesNotMatch(panel, /code: \{view\.code\}/, 'the internal code is never printed to the visitor');
    assert.match(panel, /data-scan-error=\{view\.code\}/);
    assert.match(panel, /CommandBlock command=\{CLI_QUICK_COMMAND\}/);
  });
});

describe('no failure state shows a raw code, number or upstream text', () => {
  const lib2 = lib;
  it('every sentence is free of HTTP numbers, error identifiers and host internals', () => {
    for (const c of Object.keys(lib2.SCAN_ERRORS)) {
      const { sentence } = lib2.scanErrorView(c);
      assert.doesNotMatch(sentence, /\b[45]\d\d\b|ECONN|ENOTFOUND|ETIMEDOUT|AbortError|credential|git-host|\bHTTP\b|undefined|\[object/i, `${c}: ${sentence}`);
    }
  });
  it('each failure the free scan can meet has its own code and a next step', () => {
    for (const c of ['bad-url', 'private-or-missing', 'repo-not-found', 'rate-limit', 'host-unreachable', 'timeout', 'too-large']) {
      assert.ok(lib2.isScanErrorCode(c), c);
    }
    assert.equal(lib2.classifyRepoReadFailure('fetch failed: ECONNREFUSED 140.82.0.1:443'), 'host-unreachable');
    assert.equal(lib2.classifyRepoReadFailure('repository has too many files for this read'), 'too-large');
    assert.equal(lib2.classifyRepoReadFailure('something unforeseen'), 'host-credential', 'control: unknown stays our-side, never blamed on the repository');
  });
});
