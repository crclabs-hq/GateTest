// =============================================================================
// `sql.unsafe(...)` is a raw SQL FRAGMENT, never a statement.
//
// Defect (2026-11-02): audit-log-store.js, customer-memory.ts and
// fix-registry-store.js did `await sql.unsafe(CREATE_TABLE_SQL)`. In the Neon
// driver `unsafe` only builds a fragment to embed in a tagged template; awaiting
// it sends nothing. The audit log's table was never created and every read
// returned a fragment object: success reported, nothing done (Doctrine 1).
// Dynamic text runs through `sql.query(text, params)` (one statement) or a
// tagged template; schema scripts go through lib/sql-statements.js.
//
// Rule: every `.unsafe(` call in shipped code sits inside a `${ ... }` of a
// template literal. Pure text analysis over website/app, src, scripts, bin, lib.
// =============================================================================
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIRS = ['website/app', 'src', 'scripts', 'bin', 'lib'];
const EXT = /\.(js|ts|tsx|mjs|cjs)$/;
const { stripStringsAndComments } = require('../src/core/source-strip');
const SKIP = new Set(['node_modules', '.next', '.git']);

function files(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, out);
    else if (EXT.test(e.name)) out.push(p);
  }
  return out;
}

// Offsets of `.unsafe(` calls that are not inside a template-literal `${ }`.
// Comments and string literals are masked by the repo's one stripper (positions
// preserved), so prose that mentions `sql.unsafe(` never counts.
function statementUnsafeCalls(src) {
  const bad = [];
  const code = stripStringsAndComments(src);
  const re = /\.unsafe\s*\(/g;
  let m;
  while ((m = re.exec(code))) {
    const tick = src.lastIndexOf('`', m.index);
    const between = tick === -1 ? '' : src.slice(tick, m.index);
    const opened = (between.match(/\$\{/g) || []).length;
    const closed = (between.match(/\}/g) || []).length;
    if (opened > closed) continue; // embedded fragment
    bad.push(m.index);
  }
  return bad;
}

describe('sql.unsafe is only ever an embedded fragment', () => {
  it('no shipped file calls .unsafe( as a statement', () => {
    const offenders = [];
    for (const d of DIRS) {
      for (const f of files(path.join(ROOT, d))) {
        const src = fs.readFileSync(f, 'utf8');
        for (const at of statementUnsafeCalls(src)) {
          offenders.push(`${path.relative(ROOT, f)}:${src.slice(0, at).split('\n').length}`);
        }
      }
    }
    assert.deepEqual(offenders, [], `.unsafe( outside a \${ } runs nothing; use sql.query(text, params): ${offenders.join(', ')}`);
  });

  it('control: the analyzer flags an awaited, a returned and an assigned call', () => {
    assert.equal(statementUnsafeCalls('await sql.unsafe(CREATE);').length, 1);
    assert.equal(statementUnsafeCalls('return await sql.unsafe(q, params);').length, 1);
    assert.equal(statementUnsafeCalls('const rows = await sql.unsafe(`SELECT ${x}`);').length, 1);
    assert.equal(statementUnsafeCalls('await sql\n  .unsafe(q);').length, 1);
  });

  it('control: an embedded fragment, and prose in a comment, are quiet', () => {
    assert.equal(statementUnsafeCalls('await sql`SELECT ${sql.unsafe(pred())} AS x`;').length, 0);
    assert.equal(statementUnsafeCalls('sql`WHERE a ${ok ? sql.unsafe(p) : sql.unsafe("TRUE")}`').length, 0);
    assert.equal(statementUnsafeCalls('sql`a ${x} b`;\n await sql.unsafe(q);').length, 1);
    assert.equal(statementUnsafeCalls(' * Embed it with `sql.unsafe(...)`: text').length, 0);
    assert.equal(statementUnsafeCalls('/** An embeddable raw SQL fragment, as Neon\'s sql.unsafe(raw) returns. */\nconst x = 1;').length, 0);
    assert.equal(statementUnsafeCalls('/*\n sql.unsafe(x)\n*/\n// await sql.unsafe(y)\nconst z = 1;').length, 0);
  });
});
