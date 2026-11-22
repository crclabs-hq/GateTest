const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const HardcodedUrlModule = require('../src/modules/hardcoded-url');

async function checks(rel, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hu-ipv6-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), code);
    const out = [];
    await new HardcodedUrlModule().run({ addCheck(n, p, d = {}) { out.push({ n, p, ...d }); } }, { projectRoot: root });
    return out.filter((c) => !c.p && c.n.startsWith('hardcoded-url:localhost:')).map((c) => c.severity);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('hardcodedUrl:localhost sees IPv6 loopback like 127.0.0.1', () => {
  const twin = async (rel, tpl) => {
    const v6 = await checks(rel, tpl.replace('HOST', '[::1]'));
    assert.deepStrictEqual(v6, await checks(rel, tpl.replace('HOST', '127.0.0.1')), rel);
    return v6;
  };
  it('FIRES: [::1], [0:0:0:0:0:0:0:1], [::ffff:127.0.0.1] at the same severity as 127.0.0.1', async () => {
    assert.deepStrictEqual(await twin('src/a.js', "fetch('http://HOST:3000');\n"), ['error']);
    // An object-property value is a data-table exemption for 127.0.0.1 too; parity, not a new rule.
    await twin('src/c.js', "const cfg = { apiBase: 'http://HOST:8080' };\nfetch(cfg.apiBase);\n");
    assert.deepStrictEqual(await twin('src/c2.js', "const apiBase = 'http://HOST:8080';\nfetch(apiBase);\n"), ['error']);
    assert.deepStrictEqual(await checks('src/d.js', "fetch('http://[0:0:0:0:0:0:0:1]/x');\n"), ['error']);
    assert.deepStrictEqual(await checks('src/e.js', "fetch('http://[::ffff:127.0.0.1]:80/x');\n"), ['error']);
  });
  it('QUIET: proxy slot on port 9, env default, .env.example; test path and docs match IPv4', async () => {
    assert.deepStrictEqual(await checks('src/p.ts', "export const o = { proxy: { server: 'http://[::1]:9' } };\n"), []);
    assert.deepStrictEqual(await checks('src/f.js', "const u = process.env.API_URL ?? 'http://[::1]:3000';\n"), []);
    assert.deepStrictEqual(await checks('.env.example', "API=http://[::1]:3000\n"), []);
    assert.notDeepStrictEqual(await checks('tests/t.test.js', "fetch('http://[::1]:3000');\n"), ['error']);
    await twin('tests/t.test.js', "fetch('http://HOST:3000');\n");
    await twin('docs/x.md', "run `curl http://HOST:3000`\n");
  });
  it('QUIET: a bare ::1 comparison and non-loopback IPv6 are not localhost findings', async () => {
    assert.deepStrictEqual(await checks('src/g.js', "if (ip === '::1' || ip === '::ffff:127.0.0.1') allow();\nconst L = ['::1', '[::1]'];\n"), []);
    assert.deepStrictEqual(await checks('src/h.js', "fetch('http://[2001:db8::1]/x');\n"), []);
    assert.deepStrictEqual(await checks('src/i.js', "fetch('https://[2606:4700::1111]/x');\n"), []);
  });
});

describe('hardcodedUrl: bracketed-host regex is linear on pathological input', () => {
  const cases = {
    colons: "const u = 'http://[" + ':'.repeat(512 * 1024) + "';\n",
    hexColons: "const u = 'http://[" + 'a:'.repeat(262144) + "';\n",
    brackets: "const u = 'http://" + '['.repeat(512 * 1024) + "';\n",
  };
  for (const [name, code] of Object.entries(cases)) {
    it(`finishes fast: ${name}`, async () => {
      const t = Date.now();
      await checks('src/p.js', code);
      assert.ok(Date.now() - t < 5000, `took ${Date.now() - t} ms`);
    });
  }
  it('[::] (unspecified) matches its 0.0.0.0 twin', async () => {
    const v6 = await checks('src/u.js', "fetch('http://[::]:8080');\n");
    assert.deepStrictEqual(v6, await checks('src/u2.js', "fetch('http://0.0.0.0:8080');\n"));
    assert.deepStrictEqual(v6, ['error']);
  });
});
