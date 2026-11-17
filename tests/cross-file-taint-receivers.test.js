// crossFileTaint control pairs (2026-10-03). Tallrig agents/door/app.ts:
// `i.path.join(".")` is Array.join on a zod issue path, `tool.execute(x)` and
// `this.idempotency.run(x)` are ordinary methods. Gluecron blog.tsx: a row
// looked up in a constant table by a tainted slug is the table's row. The
// real sinks beside each still fire.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CrossFileTaint = require('../src/modules/cross-file-taint.js');

async function sinks(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-taint-recv-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/app.js'), src);
    const checks = [];
    await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.rule.split(':').slice(0, 3).join(':'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const handler = (body) => `app.post('/x', async (req, res) => {\n  const input = req.body.input;\n${body}\n});\n`;

describe('crossFileTaint — not sinks', () => {
  it('a member named path: issue.path.join(".")', async () => {
    assert.deepStrictEqual(await sinks(handler('  const msg = input.issues.map((i) => i.path.join("."));\n  res.json(msg);')), []);
  });
  it('tool.execute(x) and this.idempotency.run(x)', async () => {
    assert.deepStrictEqual(await sinks(handler('  await tool.execute(input);\n  await this.idempotency.run(input);')), []);
  });
  it('a row looked up in a constant table', async () => {
    assert.deepStrictEqual(await sinks(handler('  const post = POSTS.find((p) => p.slug === input);\n  el.innerHTML = post;')), []);
  });
});

describe('crossFileTaint — still sinks', () => {
  it('path.join(root, input)', async () => {
    assert.deepStrictEqual(await sinks(handler('  const p = path.join(root, input);\n  res.send(p);')), ['taint:sink:path-join']);
  });
  it('db.execute(input) / stmt.run(input)', async () => {
    assert.deepStrictEqual(await sinks(handler('  await db.execute(input);')), ['taint:sink:sql-query']);
    assert.deepStrictEqual(await sinks(handler('  await stmt.run(input);')), ['taint:sink:sql-query']);
  });
  it('a value derived from input, not a table lookup', async () => {
    assert.deepStrictEqual(await sinks(handler('  const post = input.trimEnd();\n  el.innerHTML = post;')), ['taint:sink:dom-inject']);
  });
});

// A query's OUTPUT is not request input (2026-10-21). prisma
// packages/3-targets/7-drivers/sqlite/src/sqlite-driver.ts:100 —
//   const rows = stmt.all(...toSqliteParams(request.params)) as ReadonlyArray<…>
// the request object is only the BOUND parameter list of a prepared statement;
// `rows` is what the database returned. Tainting `rows` and then reading it
// back on the same line as `stmt.all(` reported the declaration as the sink's
// argument. Source text in the SQL position of the call still taints.
describe('crossFileTaint — query output is not a taint source', () => {
  it('prepared statement: request only in the bound parameters (prisma sqlite-driver.ts:100)', async () => {
    assert.deepStrictEqual(await sinks([
      'async function explain(request) {',
      '  const stmt = this.db.prepare(`EXPLAIN QUERY PLAN ${request.sql}`);',
      '  const rows = stmt.all(...toSqliteParams(request.params));',
      '  return { rows };',
      '}',
    ].join('\n')), []);
  });
  it('parameterised query(): request only in the values array', async () => {
    assert.deepStrictEqual(await sinks(handler('  const rows = await db.query("SELECT * FROM t WHERE id = $1", [req.query.id]);\n  res.json(rows);')), []);
  });
  it('still a sink: request input spliced into the SQL text of the same call', async () => {
    assert.deepStrictEqual(await sinks(handler('  const rows = await db.query(`SELECT * FROM t WHERE id = ${req.query.id}`);\n  res.json(rows);')), ['taint:sink:sql-query']);
  });
  it('still a sink: a tainted variable passed to a prepared statement call', async () => {
    assert.deepStrictEqual(await sinks(handler('  const rows = stmt.all(input);\n  res.json(rows);')), ['taint:sink:sql-query']);
  });
});

// A cryptographic digest of the input is safe in a PATH (jarvis-platform
// src/lib/tts.js:163-164, 2026-11-17): `readFileSync(cachePath(text))` where
// cachePath is `join(dir, createHash('sha256').update(VOICE_ID + text).digest('hex') + '.mp3')`.
// The input only feeds the hash; the digest reaches the path. Not for SQL, and
// not when the raw value rides along. createHash sits more than three lines
// above each sink so the older context-window pattern cannot decide the result.
describe('crossFileTaint — a digest in a path (src/core/digest-sanitisers.js)', () => {
  const PAD = '  // filler\n  // filler\n  // filler\n  // filler\n';
  const CRY = "import { createHash, createHmac } from 'crypto';\n";
  const hd = (body) => CRY + handler(body);
  const hashed = (use) => hd(`  const key = createHash('sha256').update(input).digest('hex');\n${PAD}${use}`);

  it('hash -> file read / write / path-join stays quiet', async () => {
    assert.deepStrictEqual(await sinks(hashed("  const b = readFileSync(join(dir, key + '.mp3'));\n  writeFileSync(join(dir, key), b);")), []);
    assert.deepStrictEqual(await sinks(hashed('  const p = path.join(root, key);\n  res.send(p);')), []);
  });
  it('the chain inline at the sink, with and without an encoding, stays quiet', async () => {
    assert.deepStrictEqual(await sinks(hd("  readFileSync(createHash('sha1').update(input).digest('hex'));")), []);
    assert.deepStrictEqual(await sinks(hd("  readFileSync(createHmac('sha256', k).update(input).digest());")), []);
  });
  it('raw -> file read still fires', async () => {
    assert.deepStrictEqual(await sinks(hashed('  readFileSync(join(dir, input));')), ['taint:sink:file-read']);
    assert.deepStrictEqual(await sinks(handler('  readFileSync(input);')), ['taint:sink:file-read']);
  });
  it('hash + raw still fires', async () => {
    assert.deepStrictEqual(await sinks(hashed('  readFileSync(join(dir, key + input));')), ['taint:sink:file-read']);
    assert.deepStrictEqual(await sinks(hd("  readFileSync(createHash('sha256').update(input).digest('hex') + input);")), ['taint:sink:file-read']);
    assert.deepStrictEqual(await sinks(hashed('  const both = key + input;\n  readFileSync(both);')), ['taint:sink:file-read']);
  });
  // Review holes (PR 8958): each fires, none involves a digest the engine can prove.
  it('a destructure is never path-safe', async () => {
    assert.deepStrictEqual(await sinks(hd('  const { name } = req.query;\n  readFileSync(path.join(dir, name));')), ['taint:sink:file-read', 'taint:sink:path-join']);
    assert.deepStrictEqual(await sinks(hd('  const { a } = req.body;\n  readFileSync(a);')), ['taint:sink:file-read']);
  });
  it('a digest name written again stops being safe (let, =, +=)', async () => {
    assert.deepStrictEqual(await sinks(hd(`  let p = createHash('sha256').update(input).digest('hex');\n${PAD}  p = input;\n  readFileSync(p);`)), ['taint:sink:file-read']);
    assert.deepStrictEqual(await sinks(hd(`  let p = createHash('sha256').update(input).digest('hex');\n${PAD}  p += input;\n  readFileSync(p);`)), ['taint:sink:file-read']);
  });
  it('createHash that is not the crypto import: local function, parameter, or no import', async () => {
    assert.deepStrictEqual(await sinks(hd("  function createHash(x) { return x; }\n  const k = createHash(input);\n" + PAD + '  readFileSync(k);')), ['taint:sink:file-read']);
    assert.deepStrictEqual(await sinks(handler(`  const k = createHash('s').update(input).digest('hex');\n${PAD}  readFileSync(k);`)), ['taint:sink:file-read']);
  });

  // Third review (PR 8958).
  it('quiet: crypto.createHash with crypto imported as const crypto = require("crypto")', async () => {
    const src = "const crypto = require('crypto');\n" + handler(`  const key = crypto.createHash('sha256').update(input).digest('hex');\n${PAD}  readFileSync(path.join(dir, key));`);
    assert.deepStrictEqual(await sinks(src), []);
  });
  it('fires: the same name proved in one handler is not believed in another', async () => {
    const two = CRY + "app.post('/a', async (req, res) => {\n  const input = req.body.input;\n  const h = createHash('sha256').update(input).digest('hex');\n" + PAD + "  readFileSync(path.join(dir, h));\n});\n"
      + "app.post('/b', async (req, res) => {\n  let h;\n  h = req.query.q;\n" + PAD + "  readFileSync(h);\n});\n";
    assert.deepStrictEqual(await sinks(two), ['taint:sink:file-read']);
  });
  it('hash -> SQL still fires', async () => {
    assert.deepStrictEqual(await sinks(hashed('  await db.query(`select * from t where k = ${key}`);')), ['taint:sink:sql-query']);
  });
});

describe('crossFileTaint — a digest-only helper called with request input', () => {
  async function pair(lib) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-taint-dig-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/lib.js'), lib);
      fs.writeFileSync(path.join(root, 'src/route.js'), "import { run } from './lib.js';\napp.get('/t', async (req, res) => {\n  res.send(await run(req.query.text));\n});\n");
      const checks = [];
      await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root });
      return checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.rule.split(':').slice(0, 3).join(':'));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  const head = "import { createHash } from 'crypto';\nimport { join } from 'path';\nimport { existsSync, readFileSync, writeFileSync } from 'fs';\n";
  const key = (expr) => `function cachePath(t) {\n  return join('/cache', ${expr} + '.mp3');\n}\n`;
  const run = "// a\n// b\n// c\n// d\nexport async function run(rawText) {\n  const text = String(rawText || '').trim();\n  const cached = cachePath(text);\n  // a\n  // b\n  // c\n  // d\n  if (existsSync(cached)) return readFileSync(cached);\n  writeFileSync(cached, 'x');\n}\n";

  it('cachePath returns only the digest: quiet', async () => {
    assert.deepStrictEqual(await pair(head + key("createHash('sha256').update('v|' + t).digest('hex')") + run), []);
  });
  it('cachePath mixes the raw value in: fires', async () => {
    assert.deepStrictEqual(await pair(head + key("createHash('sha256').update(t).digest('hex') + t") + run), ['taint:sink:file-read', 'taint:sink:file-write'].map((r) => `cross-file-${r}`));
  });
  const D = "createHash('sha256').update(t).digest('hex')";
  const both = ['taint:sink:file-read', 'taint:sink:file-write'].map((r) => `cross-file-${r}`);
  // Review holes (PR 8958): a return the helper's parser used to miss.
  const variants = {
    'an early `if (b) return b;`': `function cachePath(t, b) {\n  if (b) return b;\n  return join('/c', ${D});\n}\n`,
    'an early `if (b) { return b; }`': `function cachePath(t, b) {\n  if (b) {\n    return b;\n  }\n  return join('/c', ${D});\n}\n`,
    'a return inside a switch': `function cachePath(t, b) {\n  switch (b) {\n    case 1: return b;\n    default: return join('/c', ${D});\n  }\n}\n`,
    'a return continued on the next line': `function cachePath(t, b) {\n  return join('/c', ${D}\n    + b);\n}\n`,
    'a nested arrow returning the raw value': `function cachePath(t, b) {\n  const f = () => b;\n  return f() || join('/c', ${D});\n}\n`,
    'an arrow continued on the next line': `const cachePath = (t, b) => join('/c', ${D})\n  + b;\n`,
    'a local that holds the raw value': `function cachePath(t, b) {\n  const x = b;\n  return join('/c', ${D}, x);\n}\n`,
  };
  for (const [name, fn] of Object.entries(variants)) {
    it(`fires: ${name}`, async () => {
      assert.deepStrictEqual(await pair(head + fn + run.replace('cachePath(text)', 'cachePath(text, text)')), both);
    });
  }
  const free = {
    'a free variable added to the digest': `const z = 'k';\nfunction cachePath(t) {\n  return join('/c', ${D}) + z;\n}\n`,
    'a free variable in an || branch': `const z = 'k';\nfunction cachePath(t) {\n  return ${D} || z;\n}\n`,
    'a free property read': `const cfg = { dir: 'd' };\nfunction cachePath(t) {\n  return ${D} + cfg.dir;\n}\n`,
    'a free variable in an arrow': `const z = 'k';\nconst cachePath = (t) => join('/c', ${D}) + z;\n`,
  };
  for (const [name, fn] of Object.entries(free)) {
    it(`fires: ${name}`, async () => {
      assert.deepStrictEqual(await pair(head + fn + run), both);
    });
  }
  it('fires: the helper is rebound later in the file', async () => {
    assert.deepStrictEqual(await pair(head + `function cachePath(t) {\n  return join('/c', ${D});\n}\ncachePath = (b) => b;\n` + run), both);
  });
  it('fires: the helper name is bound as a parameter in the file', async () => {
    const other = 'export const other = (req, res, cachePath) => cachePath(req.query.text);\n';
    assert.deepStrictEqual(await pair(head + other + key(D) + run), both);
  });
  it('fires: the name is a digest in one function and the raw parameter in another', async () => {
    const lib = head + "app.get('/a', (req, res) => {\n  const input = req.body.input;\n  const h = createHash('sha256').update(input).digest('hex');\n  res.send(h);\n});\n"
      + "// a\n// b\n// c\n// d\nexport async function run(h) {\n  // a\n  // b\n  // c\n  // d\n  return readFileSync(h);\n}\n";
    assert.ok((await pair(lib)).includes('taint:sink:file-read'));
  });
  it('quiet: a digest-only helper whose only other call is a constant env read (the tts.js shape)', async () => {
    const env = "export const dirOf = () => process.env.CACHE_DIR || '/opt/cache';\n";
    assert.deepStrictEqual(await pair(head + env + `function cachePath(t) {\n  return join(dirOf(), ${D} + '.mp3');\n}\n` + run), []);
  });
  it('fires: createHash that is a local function, not the crypto import', async () => {
    const local = "import { join } from 'path';\nimport { existsSync, readFileSync, writeFileSync } from 'fs';\nfunction createHash() { return { update: () => ({ digest: (e) => e }) }; }\n";
    assert.deepStrictEqual(await pair(local + key("createHash('sha256').update(t).digest('hex')") + run), both);
  });
  it('no digest at all: fires', async () => {
    assert.deepStrictEqual(await pair(head + key('t') + run), ['taint:sink:file-read', 'taint:sink:file-write'].map((r) => `cross-file-${r}`));
  });
});
