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

  // A brace-less arm is one statement: skip it, then resume. Code after the chain is reachable.
  const wrap = (tail) => `async function f(id) {
if (a) {
${TRY}
${tail}
}
`;
  it('FIRES: else log(); then delete', async () => {
    assert.strictEqual(await fires(wrap(`} else log();
store.delete(id);`)), 1);
  });
  it('FIRES: else if (b) log(); then delete', async () => {
    assert.strictEqual(await fires(wrap(`} else if (b) log();
store.delete(id);`)), 1);
  });
  it('FIRES: else return; then delete', async () => {
    assert.strictEqual(await fires(wrap(`} else return;
store.delete(id);`)), 1);
  });
  it('FIRES: else on its own line, statement on the next, then delete', async () => {
    assert.strictEqual(await fires(wrap(`} else
log();
store.delete(id);`)), 1);
  });
  it('FIRES: else on the line after the brace, then delete', async () => {
    assert.strictEqual(await fires(wrap(`}
else conn.close();
row.destroy();`)), 1);
  });
  it('FIRES: mixed chain then a delete after the chain', async () => {
    assert.strictEqual(await fires(wrap(`} else if (b) x(); else { y(); }
store.delete(id);`)), 1);
  });
  it('FIRES: brace-less arm with a multi-line call, then delete', async () => {
    assert.strictEqual(await fires(wrap(`} else log(a,
  b);
store.delete(id);`)), 1);
  });
  it('QUIET: brace-less sibling arm holds the delete', async () => {
    assert.strictEqual(await fires(wrap(`}
else store.delete(id);`)), 0);
  });
  it('QUIET: mixed chain, delete inside the braced last arm', async () => {
    assert.strictEqual(await fires(wrap(`}
else if (b) x(); else { store.delete(id); }`)), 0);
  });
  it('QUIET: brace-less else-if arm holds the delete, braced else follows', async () => {
    assert.strictEqual(await fires(wrap(`}
else if (b) store.delete(id);
else { y(); }`)), 0);
  });
  it('FIRES: else n++ then delete', async () => {
    assert.strictEqual(await fires(wrap(`} else n++
store.delete(id);`)), 1);
  });
  it('FIRES: else n-- then delete', async () => {
    assert.strictEqual(await fires(wrap(`} else n--
store.delete(id);`)), 1);
  });
  it('FIRES: else i++ then delete', async () => {
    assert.strictEqual(await fires(wrap(`} else i++
store.delete(id);`)), 1);
  });
  it('QUIET: else x = continues onto the next line, delete is its value (quiet)', async () => {
    assert.strictEqual(await fires(wrap(`}
else x =
  store.delete(id);`)), 0);
  });
});
