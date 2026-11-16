'use strict';
// Item 5: a retry loop with no pause between attempts is flagged when unbounded or large.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const RetryHygiene = require('../src/modules/retry-hygiene');

async function rules(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-retry-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), code);
    const names = [];
    await new RetryHygiene().run({ addCheck: (n, p) => { if (p === false) names.push(n.split(':')[1]); } }, { projectRoot: root });
    return names.filter((n) => n === 'no-delay-loop'); // the other retry rules have their own tests
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function message(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-retry-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), code);
    let text = '';
    await new RetryHygiene().run({ addCheck: (n, p, d = {}) => { if (p === false && n.includes('no-delay-loop')) text = d.message; } }, { projectRoot: root });
    return text;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const loop = (head, inner = '') => `async function f() {
  ${head} {
    try {
      await doWork();
      return;
    } catch (e) {
      ${inner}
      continue;
    }
  }
}
`;

describe('retryHygiene no-delay-loop (item 5)', () => {
  it('flags a large or unbounded catch-continue loop with no delay', async () => {
    assert.deepStrictEqual(await rules(loop('for (let i = 0; i < 100000; i++)')), ['no-delay-loop']);
    assert.deepStrictEqual(await rules(loop('while (true)')), ['no-delay-loop']);
    assert.deepStrictEqual(await rules(`const MAX = 1000;\n${loop('for (let i = 0; i < MAX; i++)')}`), ['no-delay-loop']);
  });

  it('stays quiet with a delay, a small bound, or no retry shape', async () => {
    assert.deepStrictEqual(await rules(loop('for (let i = 0; i < 100000; i++)', 'await sleep(100 * 2 ** i);')), []);
    assert.deepStrictEqual(await rules(loop('while (true)', 'await new Promise((r) => setTimeout(r, 50));')), []);
    assert.deepStrictEqual(await rules(loop('for (let i = 0; i < 3; i++)')), []);
    assert.deepStrictEqual(await rules(loop('for (let i = 0; i < 5; i++)')), []);
    assert.deepStrictEqual(await rules(loop('for (let i = 0; i < items.length; i++)')), []);
    // an ancestor-directory walk: a swallowed stat failure that moves on is not a retry
    assert.deepStrictEqual(await rules('function up(d) {\n  for (;;) {\n    try { if (fs.statSync(d).isFile()) return d; } catch { /* not here */ }\n    d = path.dirname(d);\n  }\n}\n'), []);
    assert.deepStrictEqual(await rules('async function f(xs) {\n  for (let i = 0; i < 100000; i++) {\n    total += xs[i];\n  }\n}\n'), []);
  });
});

describe('retryHygiene loops bounded inside the catch or by a deadline (review of 78a35cd5)', () => {
  const graceful = (limit) => `function enqueue(f) {
  let n = 0;
  while (true) {
    try {
      return f();
    } catch (e) {
      if (n < ${limit}) {
        n++;
        continue;
      }
      throw e;
    }
  }
}
`;
  it('a counter bounded in the catch by a small constant is quiet (graceful-fs shape)', async () => {
    assert.deepStrictEqual(await rules(graceful(5)), []);
    assert.deepStrictEqual(await rules(graceful(3)), []);
  });
  it('a larger counter bound says "bounded by N" and still lacks a delay', async () => {
    assert.deepStrictEqual(await rules(graceful(50)), ['no-delay-loop']);
    assert.match(await message(graceful(50)), /is bounded by 50 attempts/);
  });
  it('a deadline-bounded spin says so instead of "no attempt bound"', async () => {
    const spin = 'function lock(dir) {\n  const deadline = Date.now() + 5000;\n  for (;;) {\n    try { fs.mkdirSync(dir); break; } catch (e) {\n      if (Date.now() > deadline) throw e;\n    }\n  }\n}\n';
    assert.match(await message(spin), /bounded only by a deadline, not by attempts/);
    assert.ok(!/no attempt bound/.test(await message(spin)));
  });

  it('stream-read loops that skip a bad frame are not retry loops (gluecron ai-provider, jarvis agent.js)', async () => {
    for (const src of [
      'async function f(res) {\n  const reader = res.body.getReader();\n  for (;;) {\n    const { value, done } = await reader.read();\n    if (done) break;\n    for (const line of lines) {\n      let chunk;\n      try {\n        chunk = JSON.parse(line);\n      } catch {\n        continue;\n      }\n    }\n  }\n}\n',
      'async function g(reader) {\n  for (;;) {\n    const { done, value } = await reader.read();\n    if (done) break;\n    let ev; try { ev = JSON.parse(value); } catch { continue; }\n  }\n}\n',
      'function h(items) {\n  while (true) {\n    const item = items.shift();\n    try { use(item); } catch { continue; }\n  }\n}\n',
    ]) assert.deepStrictEqual(await rules(src), [], src);
  });

  it('a true retry still fires', async () => {
    assert.deepStrictEqual(await rules('async function f(u) {\n  for (;;) {\n    try { return await call(u); } catch { continue; }\n  }\n}\n'), ['no-delay-loop']);
    assert.deepStrictEqual(await rules('async function f() {\n  let attempt = 0;\n  while (true) {\n    try { await op(); break; } catch (e) { attempt++; }\n  }\n}\n'), ['no-delay-loop']);
  });

  it('a slug-collision loop that continues only for one named error and exits on the rest is not a blind retry', async () => {
    const slug = 'async function create(db, base) {\n  for (let attempt = 0; attempt < 6; attempt++) {\n    const slug = attempt === 0 ? base : base + "-" + rand();\n    try {\n      const [row] = await db.insert(t).values({ slug }).returning();\n      return row;\n    } catch (err) {\n      const code = err && err.code;\n      if (code === "23505") continue;\n      console.error(err);\n      return null;\n    }\n  }\n  return null;\n}\n';
    assert.deepStrictEqual(await rules(slug), []);
    // gluecron marketplace.ts:192: the condition is a call chain on the message
    assert.deepStrictEqual(await rules(slug.replace('if (code === "23505") continue;', 'if (String(err?.message || "").includes("duplicate")) continue;')), []);
    // control: the same loop that continues on EVERY error is a blind retry
    assert.deepStrictEqual(await rules(slug.replace('if (code === "23505") continue;', 'continue;')), ['no-delay-loop']);
  });

});

describe('retryHygiene: a named error is no excuse unless the retried input changes (round 4)', () => {
  const catchLoop = (cond, setup = '', arg = 'base') => `async function f(db, op, base) {\n  for (let attempt = 0; attempt < 30; attempt++) {\n    ${setup}\n    try {\n      return await op(${arg});\n    } catch (e) {\n      if (${cond}) continue;\n      throw e;\n    }\n  }\n}\n`;

  it('named TRANSIENT errors with no delay are exactly the finding', async () => {
    for (const cond of ["e.code === 'ECONNRESET'", "e.code === 'ETIMEDOUT' || e.status === 503", 'e.status === 429', 'e instanceof NetworkError', 'isTransient(e)']) {
      assert.deepStrictEqual(await rules(catchLoop(cond)), ['no-delay-loop'], cond);
      // even with a fresh value per attempt: the dependency is down, not colliding
      assert.deepStrictEqual(await rules(catchLoop(cond, 'const v = Math.random();', 'v')), ['no-delay-loop'], `${cond} + fresh value handed to the call`);
    }
  });

  it('a collision class on a FIXED value is a finding; with a fresh value per attempt it is not', async () => {
    assert.deepStrictEqual(await rules(catchLoop("e.code === '23505'")), ['no-delay-loop']);
    assert.deepStrictEqual(await rules(catchLoop("e.code === '23505'", 'const v = base + "-" + Math.floor(Math.random() * 65535);', 'v')), []);
    assert.deepStrictEqual(await rules(catchLoop("e.code === '23505'", 'const v = attempt === 0 ? base : `${base}-${attempt}`;', 'v')), []);
    assert.deepStrictEqual(await rules(catchLoop("e.code === '23505'", '', 'base + "-" + Math.random()')), []);
  });

  it('a value reassigned in the loop but NOT given to the retried call is not "the input changes"', async () => {
    // the fresh value exists, but op(base) is the same call every attempt: still a blind retry
    assert.deepStrictEqual(await rules(catchLoop("e.code === '23505'", 'const v = base + "-" + Math.floor(Math.random() * 65535);')), ['no-delay-loop']);
    assert.deepStrictEqual(await rules(catchLoop("e.code === '23505'", 'const v = attempt === 0 ? base : `${base}-${attempt}`;')), ['no-delay-loop']);
    assert.deepStrictEqual(await rules(catchLoop("e.code === '23505'", 'let v = 0; v = Date.now();')), ['no-delay-loop']);
    // the fresh value built over several lines (gluecron agent-marketplace.ts:362) and handed to the call is still the legitimate retry
    const multi = 'const v =\n      attempt === 0\n        ? base\n        : `${base}-${Math.floor(Math.random() * 0xffff)\n            .toString(16)}`;';
    assert.deepStrictEqual(await rules(catchLoop("e.code === '23505'", multi, 'v')), []);
    assert.deepStrictEqual(await rules(catchLoop("e.code === '23505'", multi)), ['no-delay-loop']);
    // control: the same setup, handed to the call, is the legitimate collision retry
    assert.deepStrictEqual(await rules(catchLoop("e.code === '23505'", 'let v = 0; v = Date.now();', 'v')), []);
  });

  it('a catch that puts the item back is a retry loop even though the loop consumes a queue', async () => {
    const queueLoop = 'async function drain(queue) {\n  while (queue.length) {\n    const job = queue.shift();\n    try {\n      await run(job);\n    } catch {\n      queue.push(job);\n      continue;\n    }\n  }\n}\n';
    assert.deepStrictEqual(await rules(queueLoop), ['no-delay-loop']);
    // control: dropping the failed item is not a retry
    assert.deepStrictEqual(await rules(queueLoop.replace('queue.push(job);\n      continue;', 'log(job);\n      continue;')), []);
  });

  it('a BFS crawler that records a failed page and moves on is not a retry (safe-fs.js, interactive-elements.js)', async () => {
    const crawl = 'async function crawl(page, base) {\n  const queue = [base];\n  const errors = [];\n  while (queue.length > 0) {\n    const url = queue.shift();\n    try {\n      await page.goto(url);\n    } catch (err) {\n      errors.push({ url, message: String(err) });\n      continue;\n    }\n  }\n}\n';
    assert.deepStrictEqual(await rules(crawl), []);
    // control: pushing the SAME url back is a retry
    assert.deepStrictEqual(await rules(crawl.replace('errors.push({ url, message: String(err) });', 'queue.push(url);')), ['no-delay-loop']);
  });
});


describe('retryHygiene: the gluecron shape written the usual way, and loops that iterate over their counter', () => {
  const loop = (head, call, catchBody) => `async function f(db, op, base, url) {\n  ${head} {\n    try {\n      return await ${call};\n    } catch (e) {\n      ${catchBody}\n    }\n  }\n}\n`;
  const slug = (assign) => loop('for (let i = 0; i < 20; i++)', 'db.insert({ slug })', `if (e.code === '23505') { ${assign}continue; }\n      throw e;`).replace('async function f(db, op, base, url) {', 'async function f(db, op, base, url) {\n  let slug = base;');

  it('statements before the continue inside the named-error branch: a fresh value assigned there is the legitimate retry', async () => {
    assert.deepStrictEqual(await rules(slug("slug = base + '-' + rand(); ")), []);
    assert.deepStrictEqual(await rules(slug('slug = `${base}-${rand()}`;\n        ')), []);
    // control: the same branch assigning a FIXED value is a blind retry
    assert.deepStrictEqual(await rules(slug("slug = base + '-x'; ")), ['no-delay-loop']);
    // control: nothing assigned, nothing changes
    assert.deepStrictEqual(await rules(slug('')), ['no-delay-loop']);
  });

  it('the loop counter given to the attempted call is an iteration over inputs: pagination and port probes are quiet', async () => {
    assert.deepStrictEqual(await rules(loop('for (let page = 1; page <= 50; page++)', 'fetchPage(page)', 'log(e); continue;')), []);
    assert.deepStrictEqual(await rules(loop('for (let port = 3000; port < 3100; port++)', 'listen(port)', 'continue;')), []);
    // control: the same loop with a call that does NOT receive the counter is a retry of one operation
    assert.deepStrictEqual(await rules(loop('for (let page = 1; page <= 50; page++)', 'fetchPage(url)', 'log(e); continue;')), ['no-delay-loop']);
  });

  it('an attempt number handed to the call is quiet for a non-transient class and still fires for a transient one', async () => {
    const opt = (cls) => loop('for (let attempt = 0; attempt < 20; attempt++)', 'op({ base, attempt })', `if (e.code === '${cls}') { continue; }\n      throw e;`);
    assert.deepStrictEqual(await rules(opt('23505')), []);
    assert.deepStrictEqual(await rules(opt('ECONNRESET')), ['no-delay-loop']);
    assert.deepStrictEqual(await rules(opt('ETIMEDOUT')), ['no-delay-loop']);
  });
});
