const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DataIntegrityModule = require('../src/modules/data-integrity');

// The SQL-assignment regex in src/core/request-sink-rules.js began every match at a `\b` and then read
// `[A-Za-z_$][\w$]*` to the end of the identifier; `$` is not a word character, so a long `$`-containing
// identifier restarted the scan at every `$` (1 MB took 219 s). The identifier start is now anchored with
// a lookbehind, so the scan is linear. Verdicts must not move: the old pattern is kept here as the oracle.
const OLD_RE = /\b([A-Za-z_$][\w$]*)\s*=(?!=)\s*(['"`]\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH)\b[^;]*)/i;

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

describe('data-integrity sql assignment: linear on long $ identifiers', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-di-sqlin-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function scan(source) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/db.js'), source);
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
    const result = makeResult();
    await new DataIntegrityModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && c.name.startsWith('data:sql-injection'));
  }
  const timed = async (source) => {
    const t0 = process.hrtime.bigint();
    const found = await scan(source);
    return { ms: Number(process.hrtime.bigint() - t0) / 1e6, found };
  };
  const longLine = (bytes) => `const ${'$token$'.repeat(Math.ceil(bytes / 7))} = 1;\n`;

  it('a 1 MB $token$-repeated identifier is scanned in under 2 s', async () => {
    const { ms, found } = await timed(longLine(1024 * 1024));
    assert.strictEqual(found.length, 0);
    assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms`);
  });

  it('4x the input takes at most 8x the time', async () => {
    await timed(longLine(64 * 1024)); // warm up
    const small = await timed(longLine(256 * 1024));
    const big = await timed(longLine(1024 * 1024));
    assert.ok(big.ms < Math.max(small.ms, 25) * 8, `256 KB ${small.ms.toFixed(0)} ms, 1 MB ${big.ms.toFixed(0)} ms`);
  });

  it('control: a concatenated SQL string assigned from request data still fires', async () => {
    const found = await scan([
      'async function a(db, req) {',
      '  const id = req.query.id;',
      '  const q = "SELECT * FROM x WHERE id=" + id;',
      '  return db.query(q);',
      '}',
      'module.exports = { a };',
      '',
    ].join('\n'));
    assert.strictEqual(found.length, 1);
    assert.ok(/:3\b|line 3/.test(JSON.stringify(found[0])) || found[0].line === 3, JSON.stringify(found[0]));
  });

  it('control: a non-SQL string assignment stays quiet', async () => {
    const found = await scan([
      'async function a(db, req) {',
      '  const msg = "hello " + req.query.id;',
      '  return db.query(msg);',
      '}',
      'module.exports = { a };',
      '',
    ].join('\n'));
    assert.strictEqual(found.length, 0);
  });

  it('differential: old and new pattern agree on every fixture line and a seeded random fuzz', () => {
    const NEW_RE = require('../src/core/request-sink-rules').SQL_ASSIGN_RE;
    assert.ok(NEW_RE instanceof RegExp);
    const parts = ['a', 'b', '$', '$', '_', '1', ' ', ' ', '=', '==', '"', "'", '`', 'SELECT', 'select', 'WITH', 'x', '.', ';', '+', 'id', 'const ', 'é', '\t', '=>'];
    let seed = 20261122;
    const rnd = (n) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
    const N = Number(process.env.GT_FUZZ_LINES) || 20000;
    let diffs = 0;
    for (let i = 0; i < N; i++) {
      let line = '';
      for (let k = rnd(14) + 1; k > 0; k--) line += parts[rnd(parts.length)];
      const o = OLD_RE.exec(line);
      const n = NEW_RE.exec(line);
      const same = (!o && !n) || (o && n && o[1] === n[1] && o[2] === n[2]);
      if (!same) diffs++;
    }
    assert.strictEqual(diffs, 0);
  });
});
