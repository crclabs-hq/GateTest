const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { assertNotSuperlinear } = require('./helpers/bounded-work');

const ErrorSwallowModule = require('../src/modules/error-swallow');

async function scan(body) {
  const root = makeTempDir('es-ret-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), body);
  const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  await new ErrorSwallowModule().run(result, { projectRoot: root });
  fs.rmSync(root, { recursive: true, force: true });
  return result.checks.filter((c) => /catch-noop/.test(c.name));
}
const fn = (stmt) => `export async function f(res: any, p: Promise<void>) {\n  ${stmt}\n}\n`;

describe('errorSwallow catch-noop: a sentinel returned to the caller (control pair)', () => {
  // FIRES: still a blocking error.
  for (const stmt of ['p.catch(() => {});', 'await p.catch(() => null);', 'p.catch(noop);']) {
    it(`fires as error: ${stmt}`, async () => {
      const c = await scan(fn(stmt));
      assert.strictEqual(c.length, 1);
      assert.strictEqual(c[0].severity, 'error');
    });
  }
  it('return of a bare `() => {}` catch stays an error (returns undefined from a swallow)', async () => {
    const c = await scan(fn('return p.catch(() => {});'));
    assert.strictEqual(c[0].severity, 'error');
  });

  // QUIET: downgraded to the checked-return warning.
  const returned = [
    'return (await res.json().catch(() => null)) as Answer | null;',
    'return (await res.json().catch(() => null));',
    'return (await res.json().catch(() => null))!;',
    'return (await res.json().catch(() => null)) satisfies Answer | null;',
    'return (await res.json().catch(() => undefined));',
  ];
  for (const stmt of returned) {
    it(`warns, not errors: ${stmt}`, async () => {
      const c = await scan(fn(stmt));
      assert.strictEqual(c.length, 1);
      assert.strictEqual(c[0].severity, 'warning');
      assert.strictEqual(c[0].guarded, 'consumed-sentinel');
    });
  }

  it('assigned-then-read idiom is unchanged (a read that is not a test stays a warning)', async () => {
    const c = await scan(fn('const u = await res.json().catch(() => null);\n  return wrap(u);'));
    assert.strictEqual(c[0].severity, 'warning');
    assert.strictEqual(c[0].guarded, 'consumed-sentinel');
  });
  it('assigned-then-tested idiom is quiet', async () => {
    const c = await scan(fn('const u = await res.json().catch(() => null);\n  if (!u) return 404;'));
    assert.strictEqual(c.length, 0);
  });
  it('assigned-never-read still errors', async () => {
    const c = await scan(fn('const u = await res.json().catch(() => null);\n  return 1;'));
    assert.strictEqual(c[0].severity, 'error');
  });

  // Tail too broad: a runtime operator after the cast is not a type, so the
  // value is not just returned. These stay blocking errors.
  for (const tail of ['as T, other;', 'as T && f();', 'as T + 1;', 'as T || fb;', 'as T ?? x;', 'as T ? a : b;']) {
    it(`fires as error: return (...) ${tail}`, async () => {
      const c = await scan(fn(`return (await res.json().catch(() => null)) ${tail}`));
      assert.strictEqual(c[0].severity, 'error');
    });
  }
  for (const tail of ['as const;', 'as unknown as Map<string, T[]> | null;', 'as T!; // note']) {
    it(`warns: return (...) ${tail}`, async () => {
      const c = await scan(fn(`return (await res.json().catch(() => null)) ${tail}`));
      assert.strictEqual(c[0].severity, 'warning');
    });
  }

  // The tail is a non-space last character on purpose: trailing spaces are
  // trimmed, so a whitespace-only tail never reaches the backtracking path.
  const SHAPES = {
    'return tail (cast regex)': (n) => `return (await res.json().catch(() => null))${' '.repeat(n)}x;`,
    'bare statement tail (rethrow regex)': (n) => `p.catch(() => null)${' '.repeat(n)}x;`,
    'Promise.all slot tail': (n) => `const [a] = await Promise.all([\n    p.catch(() => null))${' '.repeat(n)}x;`,
  };
  for (const [label, line] of Object.entries(SHAPES)) {
    it(`linear work, no ReDoS: ${label}`, async () => {
      const make = (n) => { const src = fn(line(n)); return () => scan(src); };
      await assertNotSuperlinear(assert, label, make, { sizes: [12500, 100000] });
    });
  }
});
