'use strict';

/**
 * GT-F.37: (1) an approval older than the main-history window reads "not
 * checked", never a false unapproved_merge alert; (3) the pre-merge re-read
 * also compares the review comments and the CI verdict on the head.
 * Item (2), whether Gluecron enforces `{ sha }` on the merge call, is
 * unverified and not probed by policy (a probe is a real merge).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { NOW, createFakeSql, pairPhone, headersOf, bearer, makeSource, greenChecks, approvalComment, SHA, guarded } = require('./ops-app-helpers');
const { findUnapprovedMerges } = require('../website/app/lib/ops-app/merges');
const { MAIN_HISTORY_LIMIT } = require('../website/app/lib/ops-app/config');

const WEB = 'https://gluecron.test';

describe('GT-F.37 (1): approval older than the main window', () => {
  const approved = 'c8d1a51c' + '0'.repeat(32);
  const top = '1539a24d' + '0'.repeat(32);
  const oldMain = SHA('7');
  const mid = SHA('5');
  const filler = (n) => Array.from({ length: n }, (_, i) => ({ sha: String(i + 1).padStart(40, '0') }));
  const build = (main) => makeSource({
    merged: [{ number: 6795, title: 'm', baseBranch: 'main', mergedAt: NOW.toISOString(), url: '/o/r/pulls/6795' }],
    details: { 6795: { number: 6795, title: 'm', baseBranch: 'main', mergedAt: NOW.toISOString(), comments: [approvalComment(approved)], mergeCommitSha: top, baseShaAtMerge: SHA('9') } },
    commits: {
      [top]: { sha: top, message: 'Merge main into fix/x', parentShas: [mid, oldMain] },
      [mid]: { sha: mid, message: 'Merge main into fix/x', parentShas: [approved, oldMain] },
      [approved]: { sha: approved, message: 'fix', parentShas: [SHA('8')] },
    },
    main,
  });

  it('full window that does not hold the main parent: not checked, no alert', async () => {
    const found = await findUnapprovedMerges({ source: build(filler(MAIN_HISTORY_LIMIT)), webBase: WEB, now: NOW });
    assert.deepEqual(found.unapprovedMerges, []);
    assert.ok(found.notChecked.some((n) => /#6795.*not checked: approval older than the window/.test(n)), found.notChecked.join('|'));
  });

  it('control: the main parent inside the window is approved quietly', async () => {
    const found = await findUnapprovedMerges({ source: build([...filler(MAIN_HISTORY_LIMIT - 1), { sha: oldMain }]), webBase: WEB, now: NOW });
    assert.deepEqual(found.unapprovedMerges, []);
    assert.deepEqual(found.notChecked, []);
  });

  it('control: a short window (all of main read) without the parent is a real finding', async () => {
    const found = await findUnapprovedMerges({ source: build(filler(5)), webBase: WEB, now: NOW });
    assert.deepEqual(found.unapprovedMerges.map((p) => p.number), [6795]);
  });
});

describe('GT-F.37 (3): the pre-merge re-read checks reviews and CI', () => {
  const HEAD = SHA('a');
  const pr = { number: 12, title: 'PR', state: 'open', baseBranch: 'main', isDraft: false, url: '/o/r/pulls/12' };
  const changes = { id: 'late', body: '**Independent review: CHANGES NEEDED. Do not merge.** head `aaaaaaaa`', createdAt: '2026-10-22T12:00:00Z', author: { username: 'ccantynz' } };
  const redChecks = { ...greenChecks(HEAD), ci: { state: 'red', passed: false, details: 'CI red' } };

  async function run(mutate) {
    const source = makeSource({ prs: [pr], details: { 12: { ...pr, comments: [approvalComment(HEAD)] } }, checks: { 12: greenChecks(HEAD) } });
    let reads = 0;
    const getPr = source.getPr;
    const getChecks = source.getChecks;
    source.getPr = async (n) => { const d = await getPr(n); return reads >= 2 && mutate.comments ? { ...d, comments: [...d.comments, changes] } : d; };
    source.getChecks = async (n) => { reads += 1; return reads >= 2 && mutate.ci ? redChecks : getChecks(n); };
    const sql = createFakeSql();
    const paired = await pairPhone(sql);
    const path = '/api/admin/app/merges/12/merge';
    const rawBody = JSON.stringify({ head: HEAD });
    const signed = paired.phone.sign({ method: 'POST', path, rawBody });
    const res = await guarded.mergeAction({ sql, headers: headersOf({ ...bearer(paired.deviceToken), ...signed }), method: 'POST', path, rawBody, now: NOW, deps: { source } }, 12);
    return { res, source };
  }

  it('control: nothing changed, the merge goes ahead', async () => {
    const { res, source } = await run({});
    assert.equal(res.status, 200);
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 1);
  });

  it('a CHANGES NEEDED review lands between the check and the merge: 409 review_changed, not merged', async () => {
    const { res, source } = await run({ comments: true });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'review_changed');
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
  });

  it('CI turns red on the same head: 409 ci_changed, not merged', async () => {
    const { res, source } = await run({ ci: true });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'ci_changed');
    assert.equal(source.calls.filter((c) => c[0] === 'merge').length, 0);
  });
});
