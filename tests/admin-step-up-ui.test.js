'use strict';
/**
 * The admin UI half of step-up: a destructive button still works for a signed-in
 * admin because the call is wrapped in fetchWithStepUp (prompt, then ONE retry),
 * and no screen sends a guarded call raw.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ADMIN = path.join(__dirname, '..', 'website', 'app', 'admin');
const { fetchWithStepUp, isStepUpRequired } = require(path.join(ADMIN, 'step-up-fetch.js'));
const { runWithStepUp } = require(path.join(ADMIN, 'secrets', 'logic.js'));
const read = (p) => fs.readFileSync(path.join(ADMIN, p), 'utf8');

const refusal = () => new Response(JSON.stringify({ error: 'step_up_required', reason: 'missing' }), { status: 403 });
const okRes = () => new Response('{"ok":true}', { status: 200 });

function world({ answers, proof }) {
  const sent = []; const prompts = [];
  const queue = [...answers];
  const fetchImpl = async (...a) => { sent.push(a); return queue.shift()(); };
  const request = async () => { prompts.push(1); return proof; };
  const guarded = (fn) => runWithStepUp(fn, request); // exactly what useStepUp().guarded is
  return { sent, prompts, run: () => fetchWithStepUp(guarded, fetchImpl, '/api/admin/x', { method: 'DELETE' }) };
}

describe('fetchWithStepUp', () => {
  it('step_up_required: prompts once, then retries the same request and returns the success', async () => {
    const w = world({ answers: [refusal, okRes], proof: true });
    const res = await w.run();
    assert.equal(res.status, 200);
    assert.equal(w.prompts.length, 1);
    assert.deepEqual(w.sent.map((s) => s[0]), ['/api/admin/x', '/api/admin/x']);
  });

  it('cancelled prompt: returns the ORIGINAL refusal (readable), sends nothing more', async () => {
    const w = world({ answers: [refusal], proof: false });
    const res = await w.run();
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'step_up_required');
    assert.equal(w.sent.length, 1);
  });

  it('still refused after the proof: one retry only, no loop', async () => {
    const w = world({ answers: [refusal, refusal], proof: true });
    const res = await w.run();
    assert.equal(res.status, 403);
    assert.equal(w.sent.length, 2);
    assert.equal(w.prompts.length, 1);
  });

  it('control: a success, and a 403 that is not step-up (cross_origin), never prompt', async () => {
    const a = world({ answers: [okRes], proof: true });
    assert.equal((await a.run()).status, 200);
    assert.equal(a.prompts.length, 0);
    const b = world({ answers: [() => new Response('{"error":"cross_origin"}', { status: 403 })], proof: true });
    assert.equal((await b.run()).status, 403);
    assert.equal(b.prompts.length, 0);
    assert.equal(await isStepUpRequired(new Response('not json', { status: 403 })), false);
  });

  it('a network failure propagates to the caller (its own error path)', async () => {
    const guarded = (fn) => runWithStepUp(fn, async () => true);
    await assert.rejects(fetchWithStepUp(guarded, async () => { throw new Error('offline'); }, '/x'), /offline/);
  });
});

// Every guarded call on every screen goes through the prompt, and the screen renders the dialog.
const SCREENS = [
  ['tabs/KeysTab.tsx', ['/api/admin/keys']],
  ['tabs/EstateKeysPanel.tsx', ['/api/admin/estate-keys', '`/api/admin/estate-keys?id=']],
  ['tabs/PlatformsTab.tsx', ['`/api/admin/platforms?org=']],
  ['tabs/AccountsTab.tsx', ['`${API}?id=']],
  ['devices/DevicesPanel.tsx', ['/api/admin/ops-devices/pairing-code', '`/api/admin/ops-devices?id=']],
];

describe('the screens that fire guarded actions', () => {
  for (const [file, urls] of SCREENS) {
    it(`${file}: uses useAdminStepUp, renders {dialog}, sends each guarded URL through fetchStep`, () => {
      const src = read(file);
      assert.match(src, /useAdminStepUp\(".+"\)/);
      assert.match(src, /\{dialog\}/);
      for (const u of urls) {
        const raw = src.split('\n').filter((l) => l.includes(`fetch(${u.startsWith('`') || u.startsWith('"') ? '' : '"'}${u}`) || (l.includes('fetch(') && l.includes(u) && !l.includes('fetchStep(')));
        const guardedLines = src.split('\n').filter((l) => l.includes('fetchStep(') && l.includes(u));
        assert.ok(guardedLines.length >= 1, `${u} is sent through fetchStep`);
        // the only raw fetch of a guarded URL may be a GET (list)
        for (const l of raw) assert.doesNotMatch(l, /method:\s*"(POST|DELETE)"/, `raw mutating fetch: ${l.trim()}`);
      }
    });
  }

  it('control: the hook wires the secrets panel\'s own dialog and hook (one mechanism)', () => {
    const hook = read('useAdminStepUp.tsx');
    assert.match(hook, /from "\.\/secrets\/StepUpDialog"/);
    assert.match(hook, /from "\.\/secrets\/useStepUp"/);
    assert.match(read('secrets/StepUpDialog.tsx'), /POST|stepUp\(/); // posts through secrets/api.ts stepUp()
    assert.match(read('secrets/api.ts'), /api\/admin\/step-up/);
  });

  it('control: a screen that sent a guarded URL raw would be caught by the rule above', () => {
    const planted = 'const res = await fetch(`/api/admin/keys?revoke=${id}`, { method: "POST" });';
    assert.ok(planted.includes('fetch(') && !planted.includes('fetchStep(') && /method:\s*"POST"/.test(planted));
  });
});
