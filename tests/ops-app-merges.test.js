'use strict';

/**
 * GateTest Ops app: the merge queue and the merge action, against a mocked
 * Gluecron. Each refusal has its allowed twin: the merge test that is allowed
 * differs from every refused one in exactly one condition.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { NOW, createFakeSql, makePhone, pairPhone, headersOf, bearer, makeSource, greenChecks, approvalComment, SHA, guarded } = require('./ops-app-helpers');
const { buildMerges, findUnapprovedMerges } = require('../website/app/lib/ops-app/merges');
const { createGluecronSource } = require('../website/app/lib/ops-app/gluecron-source');

const HEAD = SHA('a');
const WEB = 'https://gluecron.test';
const openPr = (n, over = {}) => ({ number: n, title: `PR ${n}`, state: 'open', baseBranch: 'main', isDraft: false, url: `/ccantynz/gatetest/pulls/${n}`, ...over });
const detail = (n, comments, over = {}) => ({ ...openPr(n), comments, ...over });

function world(over = {}) {
  return makeSource({
    prs: [openPr(12)],
    details: { 12: detail(12, [approvalComment(HEAD)]) },
    checks: { 12: greenChecks(HEAD) },
    ...over,
  });
}

async function callMerge({ source, body = { head: HEAD }, number = 12, signKey } = {}) {
  const sql = createFakeSql();
  const paired = await pairPhone(sql);
  const path = `/api/admin/app/merges/${number}/merge`;
  const rawBody = JSON.stringify(body);
  const signature = (signKey || paired.phone).sign({ method: 'POST', path, rawBody });
  const res = await guarded.mergeAction({
    sql, headers: headersOf({ ...bearer(paired.deviceToken), ...signature }), method: 'POST', path, rawBody, now: NOW, deps: { source },
  }, number);
  return { res, sql };
}

describe('POST /merges/{n}/merge', () => {
  it('allowed when the PR is open, the head matches, CI is green and the approval is on the head', async () => {
    const source = world();
    const { res, sql } = await callMerge({ source });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { merged: true, sha: 'merge-sha' });
    assert.deepEqual(source.calls.filter((c) => c[0] === 'merge'), [['merge', 12, HEAD]], 'the host is told the verified head');
    const outcomes = sql.db.audit.filter((a) => a.action === 'merge').map((a) => a.outcome);
    assert.deepEqual(outcomes, ['started', 'merged']);
  });

  it('unsigned: refused 403 and nothing is merged', async () => {
    const source = world();
    const sql = createFakeSql();
    const paired = await pairPhone(sql);
    const res = await guarded.mergeAction({ sql, headers: headersOf(bearer(paired.deviceToken)), method: 'POST', path: '/api/admin/app/merges/12/merge', rawBody: JSON.stringify({ head: HEAD }), now: NOW, deps: { source } }, 12);
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'signature_required');
    assert.equal(source.calls.length, 0);
  });

  it('signed by the wrong key: refused 403, nothing is merged', async () => {
    const source = world();
    const { res } = await callMerge({ source, signKey: makePhone() });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'bad_signature');
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
  });

  it('head changed since the phone looked: 409 head_changed', async () => {
    const source = world({ checks: { 12: greenChecks(SHA('b')) }, details: { 12: detail(12, [approvalComment(SHA('b'))]) } });
    const { res } = await callMerge({ source });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'head_changed');
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
  });

  it('a short head is refused: the phone must send the full sha', async () => {
    const { res } = await callMerge({ source: world(), body: { head: HEAD.slice(0, 8) } });
    assert.equal(res.status, 400);
  });

  it('PR no longer open: 409 not_open', async () => {
    const source = world({ details: { 12: detail(12, [approvalComment(HEAD)], { state: 'merged' }) } });
    const { res } = await callMerge({ source });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'not_open');
  });

  it('CI not green: refused 403 ci_not_green', async () => {
    const red = { ...greenChecks(HEAD), ci: { state: 'red', passed: false, details: 'CI failed: Readiness Probe' } };
    const source = world({ checks: { 12: red } });
    const { res } = await callMerge({ source });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'ci_not_green');
    assert.match(res.body.reason, /Readiness Probe/);
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
  });

  it('CI still running is not green either', async () => {
    const running = { ...greenChecks(HEAD), ci: { state: 'pending', passed: false, details: 'CI still running' } };
    const { res } = await callMerge({ source: world({ checks: { 12: running } }) });
    assert.equal(res.body.code, 'ci_not_green');
  });

  it('no approval on the head: refused 403 no_approval (green CI is not enough)', async () => {
    const source = world({ details: { 12: detail(12, []) } });
    const { res } = await callMerge({ source });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'no_approval');
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
  });

  it('approval on an older head with a real change since: refused', async () => {
    const source = world({
      details: { 12: detail(12, [approvalComment(SHA('c'))]) },
      commits: { [HEAD]: { sha: HEAD, message: 'fix: another change', parentShas: [SHA('d')] }, [SHA('d')]: { sha: SHA('d'), message: 'x', parentShas: [SHA('e')] } },
    });
    const { res } = await callMerge({ source });
    assert.equal(res.body.code, 'no_approval');
  });

  it('CHANGES NEEDED after the approval: refused', async () => {
    const changes = { id: 'x', body: '**Independent review: CHANGES NEEDED. Do not merge.** head `aaaaaaaa`', createdAt: '2026-10-22T12:00:00Z', author: { username: 'ccantynz' } };
    const { res } = await callMerge({ source: world({ details: { 12: detail(12, [approvalComment(HEAD), changes]) } }) });
    assert.equal(res.body.code, 'no_approval');
  });

  it('a draft or a PR into another base is refused', async () => {
    assert.equal((await callMerge({ source: world({ details: { 12: detail(12, [approvalComment(HEAD)], { isDraft: true }) } }) })).res.body.code, 'no_approval');
    assert.equal((await callMerge({ source: world({ details: { 12: detail(12, [approvalComment(HEAD)], { baseBranch: 'other' }) } }) })).res.status, 403);
  });

  it('TOCTOU: the head moves after the checks and before the merge: 409 head_changed, nothing merged (control: an unmoved head merges)', async () => {
    const source = world();
    const moved = SHA('f');
    let reads = 0;
    source.getChecks = async () => { reads += 1; return greenChecks(reads >= 2 ? moved : HEAD); };
    const { res, sql } = await callMerge({ source });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'head_changed');
    assert.equal(res.body.merged, false);
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
    assert.ok(sql.db.audit.some((a) => a.action === 'merge' && a.outcome === 'failed' && /head moved/.test(a.detail)));
    const stable = world();
    const ok = await callMerge({ source: stable });
    assert.equal(ok.res.status, 200);
    assert.equal(stable.calls.find((c) => c[0] === 'merge')[2], HEAD);
  });

  it('the pre-merge re-read failing is a 502, not a merge', async () => {
    const source = world();
    let reads = 0;
    source.getChecks = async () => { reads += 1; if (reads >= 2) throw new Error('connect ECONNREFUSED'); return greenChecks(HEAD); };
    const { res } = await callMerge({ source });
    assert.equal(res.status, 502);
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
  });

  it('forged approval: a verdict from an outsider does not unlock the merge (control: the owner is the first test above)', async () => {
    const forged = { ...approvalComment(HEAD), author: { username: 'random-outsider' } };
    const source = world({ details: { 12: detail(12, [forged]) } });
    const { res } = await callMerge({ source });
    assert.equal(res.body.code, 'no_approval');
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
  });

  describe('forged "merge of main" on the head', () => {
    const approved = SHA('c'); const realMain = SHA('7'); const forgedParent = SHA('d');
    const mergeCommit = (parents, message = "Merge branch 'main' into feat/x") => ({ [HEAD]: { sha: HEAD, message, parentShas: parents }, [approved]: { sha: approved, message: 'fix', parentShas: [SHA('e')] } });
    const build = (parents, main) => world({
      details: { 12: detail(12, [approvalComment(approved)]) },
      commits: mergeCommit(parents),
      main,
    });

    it('second parent really on main: merges (the legitimate case)', async () => {
      const source = build([approved, realMain], [{ sha: realMain }]);
      const { res } = await callMerge({ source });
      assert.equal(res.status, 200);
      assert.equal(res.body.merged, true);
    });

    it('second parent NOT on main, same title: refused as no approval', async () => {
      const source = build([approved, forgedParent], [{ sha: realMain }]);
      const { res } = await callMerge({ source });
      assert.equal(res.body.code, 'no_approval');
      assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
    });

    it('main history unreadable: refused (fail closed), not merged', async () => {
      const source = build([approved, realMain], []);
      const { res } = await callMerge({ source });
      assert.equal(res.body.code, 'no_approval');
      assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
    });
  });

  it('the host adapter sends the verified sha in the merge body', async () => {
    const seen = [];
    const source = createGluecronSource({ api: async (method, path, body) => { seen.push([method, path, body]); return { status: 200, data: { merged: true } }; } });
    await source.merge(12, HEAD);
    assert.deepEqual(seen, [['POST', '/api/v2/repos/ccantynz/gatetest/pulls/12/merge', { sha: HEAD }]]);
  });

  it('main history is read in pages of 100 by offset, because the host caps a page at 100', async () => {
    const seen = [];
    const commit = (i) => ({ sha: i.toString(16).padStart(40, '0'), message: `c${i}` });
    const api = async (method, path) => {
      seen.push(path);
      const q = new URLSearchParams(path.split('?')[1]);
      const from = Number(q.get('offset')), size = Math.min(Number(q.get('limit')), 100);
      return { status: 200, data: Array.from({ length: Math.max(0, Math.min(size, 230 - from)) }, (_, k) => commit(from + k)) };
    };
    const list = await createGluecronSource({ api }).mainCommits(200);
    assert.equal(list.length, 200);
    assert.equal(list[150].sha, commit(150).sha);
    assert.deepEqual(seen.map((p) => p.split('?')[1]), ['sha=main&limit=100&offset=0', 'sha=main&limit=100&offset=100']);
    // A history shorter than the limit stops at the short page instead of asking again.
    seen.length = 0;
    const short = await createGluecronSource({ api: async (m, p) => (seen.push(p), { status: 200, data: [commit(1), commit(2)] }) }).mainCommits(200);
    assert.equal(short.length, 2);
    assert.equal(seen.length, 1);
  });

  it('the host refusing the merge is reported as merged:false with its reason, and audited', async () => {
    const source = world({ mergeAnswer: { status: 200, data: { merged: false, reason: 'CI: CI still running' } } });
    const { res, sql } = await callMerge({ source });
    assert.deepEqual(res.body, { merged: false, reason: 'CI: CI still running' });
    assert.ok(sql.db.audit.some((a) => a.action === 'merge' && a.outcome === 'refused_by_host'));
  });

  it('an unreachable host while reading is a 502, not a merge', async () => {
    const source = world();
    source.getChecks = async () => { throw new Error('connect ECONNREFUSED'); };
    const { res } = await callMerge({ source });
    assert.equal(res.status, 502);
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
  });

  it('if the audit row cannot be written, nothing is merged (fail closed)', async () => {
    const source = world();
    const sql = createFakeSql();
    const paired = await pairPhone(sql);
    const path = '/api/admin/app/merges/12/merge';
    const rawBody = JSON.stringify({ head: HEAD });
    const realSql = sql;
    const flaky = Object.assign((s, ...v) => (/INSERT INTO ops_app_audit/.test(s.join('?')) ? Promise.reject(new Error('audit down')) : realSql(s, ...v)), { db: realSql.db });
    const res = await guarded.mergeAction({ sql: flaky, headers: headersOf({ ...bearer(paired.deviceToken), ...paired.phone.sign({ method: 'POST', path, rawBody }) }), method: 'POST', path, rawBody, now: NOW, deps: { source } }, 12);
    assert.notEqual(res.status, 200);
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
  });
});

describe('GET /merges', () => {
  it('lists open PRs with ci, approval, mergeable and blockers', async () => {
    const source = world({
      prs: [openPr(12), openPr(13)],
      details: { 12: detail(12, [approvalComment(HEAD)]), 13: detail(13, []) },
      checks: { 12: greenChecks(HEAD), 13: greenChecks(SHA('b')) },
    });
    const body = await buildMerges({ source, webBase: WEB, now: NOW });
    const [a, b] = body.prs;
    assert.deepEqual(a, { number: 12, title: 'PR 12', url: `${WEB}/ccantynz/gatetest/pulls/12`, head: HEAD, ci: { status: 'success', runNumber: 249 }, approval: { recorded: true, onHead: true }, mergeable: true, blockers: [] });
    assert.equal(b.mergeable, false);
    assert.deepEqual(b.approval, { recorded: false, onHead: false });
    assert.match(b.blockers.join(' '), /no independent review/);
  });

  it('one unreadable PR is listed as not mergeable and named in notChecked; the others still load', async () => {
    const source = world({ prs: [openPr(12), openPr(14)], details: { 12: detail(12, [approvalComment(HEAD)]) } });
    const body = await buildMerges({ source, webBase: WEB, now: NOW });
    assert.equal(body.prs.length, 2);
    assert.equal(body.prs[0].mergeable, true);
    assert.equal(body.prs[1].mergeable, false);
    assert.ok(body.notChecked.some((n) => n.startsWith('PR #14')));
  });

  it('the host being down is notChecked, not an empty queue', async () => {
    const source = world();
    source.listPrs = async () => { throw new Error('gluecron GET /pulls answered HTTP 502'); };
    const body = await buildMerges({ source, webBase: WEB, now: NOW });
    assert.deepEqual(body.prs, []);
    assert.ok(body.notChecked.some((n) => /open PRs/.test(n)));
  });
});

describe('unapprovedMerges', () => {
  const day = (n) => new Date(NOW.getTime() - n * 86400000).toISOString();
  const merged = (n, ago, over = {}) => ({ number: n, title: `Merged ${n}`, baseBranch: 'main', mergedAt: day(ago), url: `/ccantynz/gatetest/pulls/${n}`, ...over });
  const mergedDetail = (n, ago, comments, mergeSha, base) => ({ ...merged(n, ago), comments, mergeCommitSha: mergeSha, baseShaAtMerge: base });

  it('flags a merge with no approval, passes one approved on the merged head, ignores old ones', async () => {
    const m1 = SHA('1'); const m2 = SHA('2'); const base = SHA('9');
    const source = makeSource({
      merged: [merged(101, 1), merged(102, 2), merged(103, 20)],
      details: {
        101: mergedDetail(101, 1, [], m1, base),
        102: mergedDetail(102, 2, [approvalComment(m2)], m2, base),
        103: mergedDetail(103, 20, [], SHA('3'), base),
      },
      commits: { [m1]: { sha: m1, message: 'x', parentShas: [SHA('4')] }, [m2]: { sha: m2, message: 'y', parentShas: [SHA('5')] } },
    });
    const { unapprovedMerges } = await findUnapprovedMerges({ source, webBase: WEB, now: NOW });
    assert.deepEqual(unapprovedMerges.map((p) => p.number), [101]);
    assert.equal(unapprovedMerges[0].url, `${WEB}/ccantynz/gatetest/pulls/101`);
  });

  it('the #6803 case: approved head, then CHANGES NEEDED, then merged anyway: flagged', async () => {
    const mergeSha = SHA('7'); const base = SHA('9');
    const changes = { id: 'c', body: '**Independent adversarial review: CHANGES NEEDED. Do not merge, even though CI run 195 is green.** The reviewer probed head `9c50e84a`', createdAt: '2026-10-22T11:42:00Z', author: { username: 'ccantynz' } };
    const source = makeSource({
      merged: [merged(6803, 0)],
      details: { 6803: mergedDetail(6803, 0, [changes], mergeSha, base) },
      commits: { [mergeSha]: { sha: mergeSha, message: "Merge branch 'main' into fix/fp-security-flow", parentShas: [SHA('6'), base] } },
    });
    const { unapprovedMerges } = await findUnapprovedMerges({ source, webBase: WEB, now: NOW });
    assert.deepEqual(unapprovedMerges.map((p) => p.number), [6803]);
    assert.equal(unapprovedMerges[0].head, SHA('6'), 'the head is the merge commit parent that is not the base');
  });

  it('the #6795 case: fast-forward merge at a head that only merged main into the approved one: not flagged', async () => {
    const approved = 'c8d1a51c' + '0'.repeat(32);
    const top = '1539a24d' + '0'.repeat(32);
    const source = makeSource({
      merged: [merged(6795, 0)],
      details: { 6795: mergedDetail(6795, 0, [approvalComment(approved)], top, SHA('7')) },
      commits: { [top]: { sha: top, message: 'Merge main into fix/fp-language-rules (resolve universal-checker.js with #6803)', parentShas: [approved, SHA('7')] }, [approved]: { sha: approved, message: 'fix', parentShas: [SHA('8')] } },
      main: [{ sha: SHA('7') }],
    });
    const { unapprovedMerges } = await findUnapprovedMerges({ source, webBase: WEB, now: NOW });
    assert.deepEqual(unapprovedMerges, []);
  });

  it('PRs merged into another branch are out of scope; a merge commit that cannot be read is notChecked, not approved', async () => {
    const source = makeSource({
      merged: [merged(201, 1, { baseBranch: 'other' }), merged(202, 1)],
      details: { 202: mergedDetail(202, 1, [], SHA('2'), SHA('9')) },
    });
    const found = await findUnapprovedMerges({ source, webBase: WEB, now: NOW });
    assert.deepEqual(found.unapprovedMerges, []);
    assert.ok(found.notChecked.some((n) => n.includes('#202')), 'unreadable merge is named, not silently passed');
  });

  it('only the newest N merged PRs are examined, and the answer says so', async () => {
    const list = Array.from({ length: 5 }, (_, i) => merged(300 + i, i / 10));
    const details = Object.fromEntries(list.map((p) => [p.number, mergedDetail(p.number, 0, [], SHA('2'), SHA('9'))]));
    const source = makeSource({ merged: list, details, commits: { [SHA('2')]: { sha: SHA('2'), message: 'x', parentShas: [SHA('1')] } } });
    const found = await findUnapprovedMerges({ source, webBase: WEB, now: NOW, cap: 3 });
    assert.equal(found.unapprovedMerges.length, 3);
    assert.ok(found.notChecked.some((n) => /newest 3 of 5/.test(n)));
  });
});
