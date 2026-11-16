'use strict';

/**
 * AUDIT-1 review blocker 2: an inline suppression comment written by the scanned repository
 * (`// secrets-ok`, `// gitleaks:allow`, ...) silenced a finding in an UNTRUSTED scan with no
 * disclosure. An untrusted scan reports the finding at its real severity and counts each
 * marker it did not honour; a trusted scan is unchanged and records how many it honoured.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.GATETEST_NO_TELEMETRY = '1';

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index.js');

const KEY = 'sk_live_abcdefghijklmnopqrstuvwx';
function repo(source, extra = {}) {
  const root = makeTempDir('gt-inline-');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"im","version":"1.0.0"}\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), source);
  for (const [rel, body] of Object.entries(extra)) fs.writeFileSync(path.join(root, rel), body);
  return root;
}
async function scan(root, mod, options = {}) {
  const prev = process.exitCode;
  try { return await new GateTest(root, { silent: true, ...options }).init().runModule(mod); } finally { process.exitCode = prev; }
}
const line = (marker) => `'use strict';\nconst k = '${KEY}'; // ${marker}\nmodule.exports = k;\n`;
const above = (marker) => `'use strict';\n// ${marker}\nconst k = '${KEY}';\nmodule.exports = k;\n`;

describe('inline suppression markers in an untrusted scan', () => {
  it('control: no marker blocks, trusted and untrusted, and says nothing about markers', async () => {
    const t = await scan(repo(line('plain comment')), 'secrets');
    assert.equal(t.gateStatus, 'BLOCKED');
    const u = await scan(repo(line('plain comment')), 'secrets', { trust: 'untrusted' });
    assert.equal(u.gateStatus, 'BLOCKED');
    assert.equal(u.trust.counts.inlineMarker, 0);
  });

  for (const [label, src] of [['secrets-ok on the line', line('secrets-ok')], ['secrets-ok above the line', above('secrets-ok')]]) {
    it(`${label}: trusted it silences (today); untrusted it is BLOCKED and the marker is counted and named`, async () => {
      const owner = await scan(repo(src), 'secrets');
      assert.notEqual(owner.gateStatus, 'BLOCKED');
      assert.equal(owner.trust.counts.inlineMarker, 0, 'trusted: the count of not-applied markers stays 0');
      assert.ok(owner.trust.inlineMarkers.honoured.some((m) => m.marker === 'secrets-ok' && m.module === 'secrets'));

      const stranger = await scan(repo(src), 'secrets', { trust: 'untrusted' });
      assert.equal(stranger.gateStatus, 'BLOCKED');
      assert.ok(stranger.trust.counts.inlineMarker >= 1);
      assert.ok(stranger.trust.withheld.some((w) => w.id === 'inlineMarker' && w.key === 'secrets-ok' && w.module === 'secrets' && w.count >= 1));
      assert.match(stranger.trust.disclosure, /Inline suppressions not applied: secrets-ok \(\d+\)/);
    });
  }

  it('a foreign marker (gitleaks:allow) in an untrusted scan is BLOCKED and counted, in the same sentence family', async () => {
    const owner = await scan(repo(line('gitleaks:allow')), 'secrets');
    assert.notEqual(owner.gateStatus, 'BLOCKED');
    const stranger = await scan(repo(line('gitleaks:allow')), 'secrets', { trust: 'untrusted' });
    assert.equal(stranger.gateStatus, 'BLOCKED');
    assert.ok(stranger.trust.counts.inlineMarker >= 1);
    assert.match(stranger.trust.disclosure, /Inline suppressions not applied: .*gitleaks:allow/);
  });

  it('another module\'s own marker (error-ok) is not honoured untrusted either', async () => {
    const src = "'use strict';\nasync function f(p) {\n  try { await p; } catch (e) {} // error-ok\n}\nmodule.exports = f;\n";
    const owner = await scan(repo(src), 'errorSwallow');
    const stranger = await scan(repo(src), 'errorSwallow', { trust: 'untrusted' });
    const count = (s) => s.results.find((r) => r.module === 'errorSwallow').checks.filter((c) => !c.passed).length;
    assert.ok(count(stranger) > count(owner), 'the swallowed catch is reported untrusted');
    assert.ok(stranger.trust.withheld.some((w) => w.key === 'error-ok'));
  });
});

// SOURCE-SHAPE TRIPWIRE, in addition to the behavioural cases above (never instead of them): a source file
// that tests an inline suppression marker (a regex literal or a quoted name) must import the one predicate
// in src/core/inline-markers.js, and every `\\bNAME-ok\\b` regex must name a marker in INLINE_MARKERS.
describe('source-shape tripwire: every module that tests a suppression marker uses the one predicate', () => {
  const { INLINE_MARKERS } = require('../src/core/inline-markers');
  const SRC = path.join(__dirname, '..', 'src');
  const files = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f); else if (f.endsWith('.js')) files.push(f);
    }
  }(SRC));
  // parse-finding.js names `library-ok`, a CHECK name its info filter recognises, not a suppression comment.
  const SELF = new Set(['inline-markers.js', 'foreign-markers.js', 'trust-context.js', 'parse-finding.js']);

  it('marker names tested in regex literals or quoted strings: the file imports inline-markers', () => {
    const offenders = [];
    for (const f of files) {
      if (SELF.has(path.basename(f))) continue;
      const text = fs.readFileSync(f, 'utf8');
      const uses = INLINE_MARKERS.some((n) => {
        const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(\\/[^/\\n]*(?<![\\w-])${esc}(?![\\w-])[^/\\n]*\\/[gimsuy]*\\.(?:test|exec)|\\.includes\\((?:'|")[^'"\\n]*${esc}|=\\s*(?:'|")${esc}(?:'|");)`).test(
          text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n'));
      }) || /const [A-Z_]+ = \/[^\n]*-ok[^\n]*\/[gimsuy]*;/.test(text);
      if (uses && !/require\('(?:\.\.\/core\/|\.\/)inline-markers'\)/.test(text)) offenders.push(path.relative(SRC, f));
    }
    assert.deepEqual(offenders, []);
  });

  it('every `\\bNAME-ok\\b` regex names a registered marker', () => {
    const unknown = [];
    for (const f of files) {
      if (SELF.has(path.basename(f))) continue;
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/\\b([a-z][a-z-]*-ok)\\b/g)) {
        if (!INLINE_MARKERS.includes(m[1])) unknown.push(`${path.relative(SRC, f)}: ${m[1]}`);
      }
    }
    assert.deepEqual(unknown, []);
  });

  it('control: the tripwire sees a module that tests a marker without the predicate', () => {
    const bad = "const SUPPRESS_RE = /\\bsecrets-ok\\b/;\nif (SUPPRESS_RE.test(line)) continue;\n";
    assert.ok(/const [A-Z_]+ = \/[^\n]*-ok[^\n]*\/[gimsuy]*;/.test(bad));
    assert.ok(!/require\('(?:\.\.\/core\/|\.\/)inline-markers'\)/.test(bad));
  });
});
