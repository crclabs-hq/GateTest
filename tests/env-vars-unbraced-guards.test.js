// envVars: an exit guard counts only when its `if` is a statement of the block it
// guards. As the UNBRACED body of another statement it runs on some paths only, so
// the later read is unguarded. Review of PR 10011 (third round, 2026-11-23): each
// FIRES shape was quiet. Every FIRES sits beside the QUIET twin that differs only
// in the guard being a direct statement (the control pair, Doctrine 3).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EnvVarsModule = require('../src/modules/env-vars');

async function errorKeys(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-env-ub-'));
  try {
    fs.writeFileSync(path.join(root, '.env.example'), 'DATABASE_URL=\n');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/app.js'), code);
    const checks = [];
    await new EnvVarsModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('env-vars:missing-from-example') && c.severity === 'error').map((c) => c.key).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const fn = (...body) => `function f(a, b) {\n${body.map((l) => `  ${l}`).join('\n')}\n}\n`;
const afn = (...body) => `async function f(a, b) {\n${body.map((l) => `  ${l}`).join('\n')}\n}\n`;
const E = (k) => `process.env.${k}`;

describe('an exit guard that is the unbraced body of another statement guards nothing after it', () => {
  const shapes = [
    ['if (a) if (!X) return;', (X) => fn(`if (a) if (!${X}) return;`, `use(${X});`)],
    ['if (a)\\n if (!X) return;', (X) => fn('if (a)', `  if (!${X}) return;`, `use(${X});`)],
    ['if (a) if (!X) { return }', (X) => fn(`if (a) if (!${X}) { return }`, `use(${X});`)],
    ['if (a)\\n if (!X) { throw }', (X) => fn('if (a)', `  if (!${X}) { throw new Error("x"); }`, `use(${X});`)],
    ['for (..) if (!X) return;', (X) => fn(`for (const i of a) if (!${X}) return;`, `use(${X});`)],
    ['for (;;) if (!X) break;', (X) => fn(`for (;;) if (!${X}) break;`, `use(${X});`)],
    ['while (a) if (!X) return;', (X) => fn(`while (a) if (!${X}) return;`, `use(${X});`)],
    ['if (a) if (!X) process.exit(1);', (X) => fn(`if (a) if (!${X}) process.exit(1);`, `use(${X});`)],
    ['else if (b) if (!X) throw', (X) => fn('if (a) { go(); } else if (b) if (!' + X + ') throw new Error("x");', `use(${X});`)],
    ['for await (..) if (!X) return;', (X) => afn(`for await (const k of go()) if (!${X}) return;`, `use(${X});`)],
    ['for await (..)\\n if (!X) return;', (X) => afn('for await (const k of go())', `  if (!${X}) return;`, `use(${X});`)],
    ['for await (..) if (!X) break;', (X) => afn(`for await (const k of go()) if (!${X}) break;`, `use(${X});`)],
    ['catch (e)\\n if (!X) return;', (X) => fn('try { go(); } catch (e)', `  if (!${X}) return;`, `use(${X});`)],
    ['a +\\n if (!X) return;', (X) => fn('const v = a +', `  if (!${X}) return;`, `use(${X});`)],
    ['go() if (!X) return; on one line', (X) => fn(`go() if (!${X}) return;`, `use(${X});`)],
    ['if (a) /* c */ if (!X) return;', (X) => fn(`if (a) /* c */ if (!${X}) return;`, `use(${X});`)],
  ];
  shapes.forEach(([name, make], n) => {
    it(`FIRES: ${name}`, async () => {
      const k = `UB_SHAPE_${n}_KEY`;
      assert.deepStrictEqual(await errorKeys(make(E(k))), [k]);
    });
  });
  it('FIRES twins kept: guard inside a braced block, else-if, braced while body', async () => {
    assert.deepStrictEqual(await errorKeys(fn(`if (a) { if (!${E('UB_T1_KEY')}) return; }`, `use(${E('UB_T1_KEY')});`)), ['UB_T1_KEY']);
    assert.deepStrictEqual(await errorKeys(fn('if (a) { go(); }', `else if (!${E('UB_T2_KEY')}) return;`, `use(${E('UB_T2_KEY')});`)), ['UB_T2_KEY']);
    assert.deepStrictEqual(await errorKeys(fn(`while (a) { if (!${E('UB_T3_KEY')}) break }`, `use(${E('UB_T3_KEY')});`)), ['UB_T3_KEY']);
  });
  it('QUIET twins: a direct statement of the function', async () => {
    assert.deepStrictEqual(await errorKeys(fn(`if (!${E('UB_Q1_KEY')}) return;`, `use(${E('UB_Q1_KEY')});`)), []);
    assert.deepStrictEqual(await errorKeys(fn(`if (!${E('UB_Q2_KEY')}) { throw new Error("x"); }`, `use(${E('UB_Q2_KEY')});`)), []);
    assert.deepStrictEqual(await errorKeys(fn('go()', `if (!${E('UB_Q3_KEY')}) return`, `use(${E('UB_Q3_KEY')});`)), []);
    assert.deepStrictEqual(await errorKeys(fn('if (a) { go(); }', `if (!${E('UB_Q4_KEY')}) return;`, `use(${E('UB_Q4_KEY')});`)), []);
    assert.deepStrictEqual(await errorKeys(afn('await go()', `if (!${E('UB_Q5_KEY')}) return`, `use(${E('UB_Q5_KEY')});`)), []);
    assert.deepStrictEqual(await errorKeys(fn('go(a, () => {\n    h();\n  })', `if (!${E('UB_Q6_KEY')}) return`, `use(${E('UB_Q6_KEY')});`)), []);
    assert.deepStrictEqual(await errorKeys(fn('const v = a ? b : c', `if (!${E('UB_Q7_KEY')}) return`, `use(${E('UB_Q7_KEY')});`)), []);
    assert.deepStrictEqual(await errorKeys(fn('for await (const k of go()) { h(k); }', `if (!${E('UB_Q8_KEY')}) return;`, `use(${E('UB_Q8_KEY')});`)), []);
  });
});
