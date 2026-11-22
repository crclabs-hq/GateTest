'use strict';

// destructive-then-forget reads only code reachable AFTER the catch. A delete in
// a sibling else/else-if arm of the if that holds the try is an alternative, not
// a successor (alecrae.com PR 9867 snooze.ts, reported by Sazvy 2026-11-22).

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const ErrorSwallowModule = require('../src/modules/error-swallow');

async function fires(code) {
  const root = makeTempDir('gt-dtf-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), code);
  const checks = [];
  await new ErrorSwallowModule().run({ addCheck: (n, p, d = {}) => checks.push({ name: n, passed: p, ...d }) }, { projectRoot: root });
  return checks.filter((c) => c.name.includes('destructive-then-forget') && !c.passed).length;
}

const TRY = `  try { const job = await getQueue().getJob(id); await job.remove(); }
  catch (err) { state = "unreachable"; console.warn("x", err); }`;

describe('destructive-then-forget: reachability after the catch', () => {
  it('QUIET: delete only in a sibling else-if / else arm (the Sazvy shape)', async () => {
    assert.strictEqual(await fires(`async function f(id) {
if (!undoable) {
${TRY}
} else if (undoable.expiresAt < Date.now()) {
  undoableEmails.delete(emailId);
  return 1;
} else { undoable.cancelFn(); undoableEmails.delete(emailId); }
  return 2;
}
`), 0);
  });
  it('FIRES: delete in the same block after the catch', async () => {
    assert.strictEqual(await fires(`async function f(id) {
if (!undoable) {
${TRY}
  undoableEmails.delete(emailId);
}
}
`), 1);
  });
  it('FIRES: delete after the if/else chain closes', async () => {
    assert.strictEqual(await fires(`async function f(id) {
if (!undoable) {
${TRY}
} else { other(); }
undoableEmails.delete(emailId);
}
`), 1);
  });
  it('FIRES: delete after an if with no else', async () => {
    assert.strictEqual(await fires(`async function f(id) {
if (!undoable) {
${TRY}
}
undoableEmails.delete(emailId);
}
`), 1);
  });
  it('FIRES: delete in a nested block inside the try arm after the catch', async () => {
    assert.strictEqual(await fires(`async function f(id) {
if (!undoable) {
${TRY}
  if (x) { undoableEmails.delete(emailId); }
} else { y(); }
}
`), 1);
  });
  it('FIRES: flat try/catch then delete (existing shape)', async () => {
    assert.strictEqual(await fires(`async function f(id) {
${TRY}
undoableEmails.delete(emailId);
}
`), 1);
  });
});
