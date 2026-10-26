'use strict';

/**
 * GateTest Ops app: approval detection, against comment shapes copied from
 * the real PRs on ccantynz/gatetest (2026-10-22 reads of #6785, #6790, #6795,
 * #6803, #6878 and the 2026-10-16/17 batch). Control pairs throughout: each
 * shape that must count sits beside the lookalike that must not.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parseVerdict, lastVerdict, assessApproval } = require('../website/app/lib/ops-app/approval');

const C = (body, at, extra = {}) => ({ id: `${at}`, body, createdAt: at, author: { username: 'ccantynz' }, ...extra });

// Verbatim openings.
const R = {
  approve6795: '**Independent adversarial re-review: APPROVE on head `c8d1a51c`.** The reviewer agent did not write the change.\n\n**All 9 vulnerabilities...',
  approve6790a: '**Independent review: APPROVE.** The reviewer agent did not write the change. It reviewed head `72b23753` against base `b10bfd77`.\n\n- **Tests:**',
  approve6790b: '**Independent review: APPROVE on head `3b350c66`.** This review covers the commits added after the `72b23753` approval.',
  approve6785: '**Independent review: APPROVE.** The reviewer agent did not write the change. It reviewed head `b06ddb10` against base `b10bfd77`.',
  approve6878: '**Independent adversarial review: APPROVE on head `f7ab255e`.** The reviewer agent did not write the change.\n\n**Probes, run across three revisions:** base `b10bfd77`, current `main` `9c50e84a`, and this PR.',
  old6525: 'Independent review — approve @ b55a22069d9c071149a910bf210b50106ee08bab\n\nThe code is approved. The merge is not ready yet',
  old6488: '## Independent review — approve @ e76ceae23b6c90c91782514f54b103673f4187fa\n\nI did not write this change.',
  changes6795: '**Independent review: CHANGES NEEDED. Do not merge.** The reviewer agent did not write the change. It ran 16 probes on head `7dbe8818` against base `b10bfd77`.',
  changes6803: '**Independent adversarial review: CHANGES NEEDED. Do not merge, even though CI run 195 is green.** The reviewer probed head `9c50e84a` against base `b10bfd77`.',
};
// Comments that mention approval but are not one.
const NOT = {
  mergeContract: '**Merge contract: both halves are met.**\n\n- **CI:** run 247 finished success.\n- **Independent review:** adversarial APPROVE on `c8d1a51c`, recorded above.',
  mergeContractOld: 'Merge contract: ci.yml run `07936b4f` is GREEN on the exact head 06d3ec86. The independent approve @ e76ceae2 is recorded above.',
  mergeCommitCheck: '**Merge-commit check: ok @ bd6de984.** This merges main c6ce7379 (the handoff) into the approved b6b91660.',
  ownerWord: 'Merging with owner approval: Craig, 2026-10-22 ~12:30Z, asked to merge the 9 green GateTest PRs. "Yes, merge all 9".',
  chat: 'looks good, approve',
};

describe('parseVerdict: the shapes that count', () => {
  it('"APPROVE on head `sha`" (the current form)', () => {
    assert.deepEqual(parseVerdict(R.approve6795), { verdict: 'approve', sha: 'c8d1a51c' });
    assert.deepEqual(parseVerdict(R.approve6878), { verdict: 'approve', sha: 'f7ab255e' });
    assert.deepEqual(parseVerdict(R.approve6790b), { verdict: 'approve', sha: '3b350c66' });
  });

  it('"APPROVE." then "reviewed head `sha` against base `sha`": the head, never the base', () => {
    assert.deepEqual(parseVerdict(R.approve6790a), { verdict: 'approve', sha: '72b23753' });
    assert.deepEqual(parseVerdict(R.approve6785), { verdict: 'approve', sha: 'b06ddb10' });
  });

  it('"approve @ <sha>" with a full 40-character sha, with or without a markdown heading', () => {
    assert.deepEqual(parseVerdict(R.old6525), { verdict: 'approve', sha: 'b55a22069d9c071149a910bf210b50106ee08bab' });
    assert.deepEqual(parseVerdict(R.old6488), { verdict: 'approve', sha: 'e76ceae23b6c90c91782514f54b103673f4187fa' });
  });

  it('CHANGES NEEDED, even when the same comment calls CI green', () => {
    assert.equal(parseVerdict(R.changes6795).verdict, 'changes');
    assert.equal(parseVerdict(R.changes6803).verdict, 'changes');
  });
});

describe('parseVerdict: the lookalikes that must not count', () => {
  for (const [name, body] of Object.entries(NOT)) {
    it(`${name} is not a verdict`, () => assert.equal(parseVerdict(body).verdict, null));
  }
  it('an opening with no verdict word is not one', () => {
    assert.equal(parseVerdict('**Independent review:** in progress, results soon').verdict, null);
  });
  it('"approved" in the opening line is not "APPROVE" (word boundary)', () => {
    assert.equal(parseVerdict('Independent review: not approved yet').verdict, null);
  });
  it('an approval naming no head sha is recorded but names no head', () => {
    assert.deepEqual(parseVerdict('**Independent review: APPROVE.** The reviewer agent did not write the change.'), { verdict: 'approve', sha: null });
  });
});

describe('lastVerdict: the last one decides', () => {
  it('CHANGES NEEDED after the last APPROVE is not approved', () => {
    const v = lastVerdict([C(R.approve6790a, '2026-10-22T00:03:00Z'), C(R.changes6795, '2026-10-22T00:16:00Z')]);
    assert.equal(v.verdict, 'changes');
  });
  it('APPROVE after CHANGES NEEDED is approved (the #6795 sequence)', () => {
    const v = lastVerdict([C(R.changes6795, '2026-10-22T00:16:00Z'), C(NOT.mergeContract, '2026-10-22T17:32:00Z'), C(R.approve6795, '2026-10-22T17:31:00Z')]);
    assert.equal(v.verdict, 'approve');
    assert.equal(v.sha, 'c8d1a51c');
  });
  it('order is by time, not by position in the list', () => {
    const v = lastVerdict([C(R.approve6795, '2026-10-22T17:31:00Z'), C(R.changes6795, '2026-10-22T00:16:00Z')]);
    assert.equal(v.verdict, 'approve');
  });
  it('unmoderated comments and bot authors are ignored', () => {
    assert.equal(lastVerdict([C(R.approve6795, '2026-10-22T17:31:00Z', { moderationStatus: 'pending' })]), null);
    assert.equal(lastVerdict([C(R.approve6795, '2026-10-22T17:31:00Z', { author: { username: 'gluecron[bot]' } })]), null);
  });
  it('only the repo owner counts: an outsider cannot forge an APPROVE (control: the owner posting the same words does count)', () => {
    const forged = C(R.approve6795, '2026-10-22T17:31:00Z', { author: { username: 'random-outsider' } });
    assert.equal(lastVerdict([forged]), null);
    assert.equal(lastVerdict([C(R.approve6795, '2026-10-22T17:31:00Z', { author: { username: 'CCantynz' } })]).verdict, 'approve', 'case-blind');
    assert.equal(lastVerdict([C(R.approve6795, '2026-10-22T17:31:00Z', { author: { login: 'ccantynz' } })]).verdict, 'approve', 'login form');
    assert.equal(lastVerdict([C(R.approve6795, '2026-10-22T17:31:00Z', { author: undefined })]), null, 'no author is not the owner');
  });
  it('an outsider cannot block either: their CHANGES NEEDED is ignored, the owner approval stands (control: the owner CHANGES NEEDED blocks)', () => {
    const outsiderChanges = C(R.changes6795, '2026-10-22T18:00:00Z', { author: { username: 'random-outsider' } });
    assert.equal(lastVerdict([C(R.approve6795, '2026-10-22T17:31:00Z'), outsiderChanges]).verdict, 'approve');
    assert.equal(lastVerdict([C(R.approve6795, '2026-10-22T17:31:00Z'), C(R.changes6795, '2026-10-22T18:00:00Z')]).verdict, 'changes');
  });
  it('no comments: null', () => {
    assert.equal(lastVerdict([]), null);
    assert.equal(lastVerdict(undefined), null);
  });
});

describe('assessApproval: on the exact head', () => {
  const head = 'c8d1a51c' + '0'.repeat(32);
  const comments = [C(R.approve6795, '2026-10-22T17:31:00Z')];

  it('approval on the head itself', async () => {
    const r = await assessApproval({ comments, head });
    assert.deepEqual([r.recorded, r.onHead], [true, true]);
  });

  it('approval on an older head, no commit lookup available: recorded but NOT on head', async () => {
    const r = await assessApproval({ comments, head: 'd'.repeat(40) });
    assert.deepEqual([r.recorded, r.onHead], [true, false]);
    assert.match(r.reason, /approved c8d1a51c/);
  });

  // #6795: approved c8d1a51c, merged at 1539a24d, which is only a merge of main.
  const mergeOfMain = { sha: '1539a24d' + '9'.repeat(32), message: 'Merge main into fix/fp-language-rules (resolve universal-checker.js with #6803)', parentShas: [head, '7279bef2' + '1'.repeat(32)] };
  const commitMap = { [mergeOfMain.sha]: mergeOfMain, [head]: { sha: head, message: 'fix: the real change', parentShas: ['e'.repeat(40)] } };
  const getCommit = async (sha) => { if (!commitMap[sha]) throw new Error('unknown commit'); return commitMap[sha]; };

  const mainShas = new Set(['7279bef2' + '1'.repeat(32)]);
  const isOnMain = async (sha) => mainShas.has(sha);

  it('a later head that only merges main still counts (the #6795 shape)', async () => {
    const r = await assessApproval({ comments, head: mergeOfMain.sha, getCommit, isOnMain });
    assert.deepEqual([r.recorded, r.onHead], [true, true]);
  });

  it('forged merge of main: the title says main but the second parent is not on main: NOT on head', async () => {
    const forged = { ...mergeOfMain, sha: '2'.repeat(40), message: "Merge branch 'main' into x", parentShas: [head, 'd'.repeat(40)] };
    const r = await assessApproval({ comments, head: forged.sha, getCommit: async (s) => (s === forged.sha ? forged : commitMap[s]), isOnMain });
    assert.deepEqual([r.recorded, r.onHead], [true, false]);
    assert.match(r.reason, /more than merges of main/);
  });

  it('every non-first parent must be on main (an octopus with one stranger is refused)', async () => {
    const octo = { ...mergeOfMain, sha: '3'.repeat(40), parentShas: [head, '7279bef2' + '1'.repeat(32), 'e'.repeat(40)] };
    const r = await assessApproval({ comments, head: octo.sha, getCommit: async (s) => (s === octo.sha ? octo : commitMap[s]), isOnMain });
    assert.equal(r.onHead, false);
  });

  it('no way to prove a parent is on main (no isOnMain): fail closed', async () => {
    const r = await assessApproval({ comments, head: mergeOfMain.sha, getCommit });
    assert.equal(r.onHead, false);
  });

  it('main history unreadable: NOT on head, with a reason', async () => {
    const r = await assessApproval({ comments, head: mergeOfMain.sha, getCommit, isOnMain: async () => { throw new Error('main unreadable'); } });
    assert.deepEqual([r.recorded, r.onHead], [true, false]);
    assert.match(r.reason, /could not read the commits/);
  });

  it('control: the same distance with a real commit in between does NOT count', async () => {
    const real = { sha: 'f'.repeat(40), message: 'fix: sneak in an unreviewed change', parentShas: [head] };
    const top = { sha: 'a'.repeat(40), message: 'Merge main into fix/x', parentShas: [real.sha, '2'.repeat(40)] };
    const map = { [real.sha]: real, [top.sha]: top, [head]: commitMap[head] };
    const r = await assessApproval({ comments, head: top.sha, getCommit: async (s) => map[s], isOnMain });
    assert.deepEqual([r.recorded, r.onHead], [true, false]);
    assert.match(r.reason, /more than merges of main/);
  });

  it('control: a two-parent commit that is not a merge of main does not count', async () => {
    const other = { sha: 'b'.repeat(40), message: 'Merge branch feature/other into fix/x', parentShas: [head, '3'.repeat(40)] };
    const r = await assessApproval({ comments, head: other.sha, getCommit: async (s) => (s === other.sha ? other : commitMap[s]), isOnMain: async () => true });
    assert.equal(r.onHead, false);
  });

  it('a failed commit read is not an approval', async () => {
    const r = await assessApproval({ comments, head: mergeOfMain.sha, getCommit: async () => { throw new Error('host down'); } });
    assert.deepEqual([r.recorded, r.onHead], [true, false]);
    assert.match(r.reason, /could not read the commits/);
  });

  it('a short sha (under 8) never matches, 7 included; 8 does', async () => {
    for (const short of ['c8d1a', 'c8d1a51']) {
      const r = await assessApproval({ comments: [C(`Independent review: APPROVE on head \`${short}\``, '2026-10-22T17:31:00Z')], head });
      assert.equal(r.onHead, false, short);
    }
    const ok = await assessApproval({ comments: [C('Independent review: APPROVE on head `c8d1a51c`', '2026-10-22T17:31:00Z')], head });
    assert.equal(ok.onHead, true);
  });

  it('merged-PR form: several candidate heads, any one may be the approved head', async () => {
    const r = await assessApproval({ comments, head: ['9'.repeat(40), head] });
    assert.equal(r.onHead, true);
  });

  it('CHANGES NEEDED last: not recorded, not on head', async () => {
    const r = await assessApproval({ comments: [...comments, C(R.changes6795, '2026-10-22T18:00:00Z')], head });
    assert.deepEqual([r.recorded, r.onHead], [false, false]);
  });

  it('no verdict at all: not recorded', async () => {
    const r = await assessApproval({ comments: [C(NOT.mergeContract, '2026-10-22T17:32:00Z')], head });
    assert.deepEqual([r.recorded, r.onHead], [false, false]);
  });
});
