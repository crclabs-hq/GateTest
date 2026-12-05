// GT-D.2: public distribution facts match the code. One test per claim.
// The scan walks website/app like tests/public-copy-vendor-neutral.test.js
// (same extension and skip rules) and strips source comments before matching.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');
const SCAN_EXT = /\.(tsx?|jsx?|mjs|cjs)$/;
// Out of scope, with the reason: internal libs and routes, admin UI, legal
// documents (Craig's), competitor copy about other products, history data,
// glossary definitions, and a third-party sample-repo note.
const SKIP = [/^lib\//, /^api\//, /^admin\//, /^legal\//, /^trust\//, /^compare\//, /^data\//, /^glossary\//, /^scan\/preview\//];

function files() {
  const out = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.next') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (SCAN_EXT.test(e.name)) out.push(p);
    }
  })(APP);
  return out.filter((p) => !SKIP.some((re) => re.test(path.relative(APP, p).split(path.sep).join('/'))));
}
function code(p) {
  return fs.readFileSync(p, 'utf8')
    .replace(/^[ \t]*\{?\/\*[\s\S]*?\*\/\}?/gm, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*\/\/[^\n]*/gm, '');
}
function hits(re, extra) {
  const bad = [];
  for (const p of files().concat(extra || [])) {
    code(p).split(/\r?\n/).forEach((l, i) => { if (re.test(l)) bad.push(`${path.relative(ROOT, p)}:${i + 1}`); });
  }
  return bad;
}

describe('GT-D.2 distribution facts', () => {
  it('no header or nav destination is an unavailable Gluecron door', () => {
    const nav = code(path.join(APP, 'components', 'site-nav.ts'));
    assert.doesNotMatch(nav, /Not available yet/i);
    assert.doesNotMatch(nav, /GLUECRON_DOOR_PATH/, 'the nav does not link the unavailable door');
    assert.doesNotMatch(nav, /Install Gluecron/);
    assert.doesNotMatch(code(path.join(APP, 'components', 'Navbar.tsx')), /NAV_ACTIONS\.install/);
  });

  it('control: the door page itself still says it is unavailable', () => {
    assert.match(code(path.join(APP, 'lib', 'gluecron-door.ts')), /Not available yet/);
  });

  it('no public page calls the GitHub App a "private beta" (absence, not a replacement claim)', () => {
    const compare = fs.readdirSync(path.join(APP, 'compare'))
      .map((d) => path.join(APP, 'compare', d, 'page.tsx')).filter((p) => fs.existsSync(p));
    assert.deepStrictEqual(hits(/private beta/i, compare), []);
  });

  it('server.json files do not say a premium key unlocks scans in the local server', () => {
    for (const f of ['server.json', 'packages/mcp-server/server.json']) {
      const raw = fs.readFileSync(path.join(ROOT, f), 'utf8');
      assert.doesNotMatch(raw, /premium/i, f);
      assert.doesNotMatch(raw, /unlocks full/i, f);
      const npm = JSON.parse(raw).versions.find((v) => v.registryType === 'npm');
      const key = npm.environmentVariables.find((e) => e.name === 'GATETEST_API_KEY');
      assert.match(key.description, /fully free/, f);
      assert.equal(key.isRequired, false, f);
    }
  });

  it('while the source repository is not public, no public page claims the engine is open source', () => {
    const dist = fs.readFileSync(path.join(APP, 'lib', 'distribution.ts'), 'utf8');
    assert.match(dist, /\{ actionPublic: false \}/, 'repo is not public; this guard is for that state');
    const bad = hits(/open[- ]source/i);
    assert.deepStrictEqual(bad, []);
    // site-nav must not claim GateTest is open source on either branch
    const nav = fs.readFileSync(path.join(APP, 'components', 'site-nav.ts'), 'utf8');
    assert.doesNotMatch(nav, /Open source/i);
  });

  it('no public page or drafted reply says GateTest is MIT-licensed (it is proprietary, Craig 2026-11-29)', () => {
    const drafter = path.join(APP, 'lib', 'hn-reply-assistant', 'drafter.js');
    assert.deepStrictEqual(hits(/\bMIT\b/, [drafter]), []);
  });

  it('control: the MIT detector fires on a real line and stays quiet beside it', () => {
    assert.ok(/\bMIT\b/.test('CLI is MIT-licensed'));
    assert.ok(/\bMIT\b/.test('free, runs on your machine, MIT'));
    assert.ok(!/\bMIT\b/.test('Free local CLI, under the GateTest proprietary licence (submit form)'));
  });

  it('control: the open-source detector fires on a real line and stays quiet beside it', () => {
    assert.ok(/open[- ]source/i.test('The engine is open source and free'));
    assert.ok(!/open[- ]source/i.test('The engine is free to run yourself'));
  });
});
