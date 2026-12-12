'use strict';

// WordPress plugin due diligence: the SBOM reads what a plugin zip ships (vendor/composer/installed.json,
// installed.php, bundled node_modules), the file cap is a stated coverage number, CycloneDX is an output
// format, and the remediation hours are a labelled estimate. Every rule has its control beside it.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { collectVendorManifests, installedToLockText, installedPhpToLockText, relabelGraph, composerSubstitutionNotes } = require('../src/core/vendor-manifests');
const { analyzeLockfileContents } = require('../src/core/license-graph');
const { collectRepoFiles } = require('../src/core/pack-context');
const { estimateRemediation, HOURS_BY_CLASS } = require('../packs/tech-dd-license/remediation-estimate');
const { splitCycloneDx, resolveOut, prepareCycloneDx } = require('../src/core/cyclonedx-output');
const { runPackAudit } = require('../bin/gatetest-audit');
const { grantFirstParty, _revokeFirstParty } = require('../src/core/licensed-modules');

before(() => grantFirstParty());
after(() => _revokeFirstParty());

const write = (root, rel, content) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
};

const V2 = { packages: [
  { name: 'acme/lib', version: '1.2.0', license: ['MIT'], require: { 'acme/dep': '^1' } },
  { name: 'acme/dep', version: '2.0.0', license: ['GPL-3.0-or-later'] },
  { name: 'acme/devtool', version: '0.1.0', license: ['MIT'] },
], 'dev-package-names': ['acme/devtool'] };
const V1 = [{ name: 'acme/old', version: 'v0.9.0', license: ['Apache-2.0'] }];
function pluginTree(root, { installed } = {}) {
  write(root, 'plug/plug.php', '<?php\n/* Plugin Name: Plug */\nif ( ! defined( \'ABSPATH\' ) ) { exit; }\n');
  if (installed !== undefined) write(root, 'plug/vendor/composer/installed.json', JSON.stringify(installed));
}

describe('vendor/composer/installed.json becomes SBOM components', () => {
  it('v2 object: names, versions, licences, purl pkg:composer, dev scope', () => {
    const g = analyzeLockfileContents({ 'v/composer.lock': installedToLockText(JSON.stringify(V2)) }, { includeDevLicenses: true });
    const by = Object.fromEntries(g.packages.map((p) => [p.name, p]));
    assert.equal(g.packages.length, 3);
    assert.equal(by['acme/lib'].purl, 'pkg:composer/acme/lib@1.2.0');
    assert.equal(by['acme/dep'].license.normalized, 'GPL-3.0-or-later');
    assert.equal(by['acme/devtool'].dev, true);
    assert.equal(by['acme/lib'].dev, false);
  });

  it('v1 array form is read the same way', () => {
    const g = analyzeLockfileContents({ 'v/composer.lock': installedToLockText(JSON.stringify(V1)) });
    assert.deepEqual(g.packages.map((p) => `${p.name}@${p.version}`), ['acme/old@v0.9.0']);
  });

  it('control: an installed.json with no packages yields zero components, not an invented one', () => {
    assert.equal(analyzeLockfileContents({ 'v/composer.lock': installedToLockText('{"packages":[]}') }).packages.length, 0);
  });

  it('installed.php lists name and version and leaves the root package out', () => {
    const php = "<?php return array(\n    'root' => array(\n        'name' => 'me/plugin',\n        'pretty_version' => 'dev-x',\n    ),\n    'versions' => array(\n        'composer/installers' => array(\n            'pretty_version' => 'v2.3.0',\n        ),\n        'me/plugin' => array(\n            'pretty_version' => 'dev-x',\n        ),\n    ),\n);\n";
    assert.deepEqual(JSON.parse(installedPhpToLockText(php)).packages.map((p) => `${p.name}@${p.version}`), ['composer/installers@v2.3.0']);
  });
});

describe('collectVendorManifests finds what the lockfile walk skips', () => {
  it('reads vendor/composer/installed.json at depth and relabels back to the real file', () => {
    const root = makeTempDir('gt-wpdd-');
    pluginTree(root, { installed: V2 });
    const v = collectVendorManifests(root);
    assert.deepEqual(Object.keys(v.sources).map((k) => v.sources[k]), ['plug/vendor/composer/installed.json']);
    const g = relabelGraph(analyzeLockfileContents(v.files, {}), v.sources);
    assert.ok(g.packages.every((p) => p.lockfile === 'plug/vendor/composer/installed.json'));
  });

  it('reads bundled node_modules package.json, scoped names included', () => {
    const root = makeTempDir('gt-wpdd-');
    write(root, 'p/node_modules/left-pad/package.json', '{"name":"left-pad","version":"1.3.0","license":"MIT"}');
    write(root, 'p/node_modules/@s/x/package.json', '{"name":"@s/x","version":"2.0.0","license":"ISC"}');
    const g = analyzeLockfileContents(collectVendorManifests(root).files, {});
    assert.deepEqual(g.packages.map((p) => p.name).sort(), ['@s/x', 'left-pad']);
  });

  it('control: a plugin with no vendor tree has no manifests and says nothing is there', () => {
    const root = makeTempDir('gt-wpdd-');
    pluginTree(root);
    const v = collectVendorManifests(root);
    assert.deepEqual(v.files, {});
    assert.equal(v.manifestsRead, 0);
  });

  it('reports a prefixed bundle as not checked rather than silently omitting it', () => {
    const root = makeTempDir('gt-wpdd-');
    write(root, 'p/vendor_prefixed/lib/a.php', '<?php');
    assert.ok(collectVendorManifests(root).notChecked.some((n) => /vendor_prefixed$/.test(n.file)));
  });
});

describe('file cap states exactly what was and was not read', () => {
  const tree = () => { const r = makeTempDir('gt-wpdd-'); for (let i = 0; i < 7; i += 1) write(r, `d/f${i}.php`, '<?php'); return r; };

  it('over the cap: read + notRead add up and the not-checked reason carries both numbers', () => {
    const notChecked = []; const stats = {};
    const files = collectRepoFiles(tree(), { extensions: ['.php'], maxFiles: 3, notChecked, stats });
    assert.equal(files.length, 3);
    assert.deepEqual([stats.read, stats.notRead, stats.truncated], [3, 4, true]);
    assert.match(notChecked[0].reason, /3 files read, 4 more matching files not read/);
  });

  it('control: under the cap nothing is truncated and no limit entry is added', () => {
    const notChecked = []; const stats = {};
    collectRepoFiles(tree(), { extensions: ['.php'], maxFiles: 50, notChecked, stats });
    assert.deepEqual([stats.read, stats.notRead, stats.truncated], [7, 0, false]);
    assert.equal(notChecked.length, 0);
  });

  it('an expired deadline stops the walk and says it was the time budget', () => {
    const notChecked = [];
    collectRepoFiles(tree(), { extensions: ['.php'], notChecked, deadlineMs: Date.now() - 1 });
    assert.match(notChecked[0].reason, /time budget exhausted/);
  });
});

describe('remediation hours are a fixed, labelled estimate', () => {
  it('sums the table and says it is an estimate', () => {
    const e = estimateRemediation([{ ruleId: 'transitive-strong-copyleft' }, { ruleId: 'reachable-advisory-cve' }, { ruleId: 'reachable-advisory-cve' }]);
    assert.equal(e.estimate, true);
    assert.equal(e.totalHours, HOURS_BY_CLASS['transitive-strong-copyleft'].hours + 2 * HOURS_BY_CLASS['reachable-advisory-cve'].hours);
    assert.match(e.caveat, /ESTIMATE/);
  });
  it('control: no findings is zero hours, and an unknown class gets the flat allowance', () => {
    assert.equal(estimateRemediation([]).totalHours, 0);
    assert.equal(estimateRemediation([{ ruleId: 'something-new' }]).totalHours, 2);
  });
});

describe('--format=cyclonedx on the audit CLI', () => {
  it('splits the format and resolves --out', () => {
    assert.deepEqual(splitCycloneDx('json,cyclonedx'), { formats: ['json'], writeFormats: ['json'], wantCycloneDx: true });
    assert.deepEqual(splitCycloneDx('cyclonedx'), { formats: ['json'], writeFormats: [], wantCycloneDx: true });
    assert.deepEqual(splitCycloneDx('json'), { formats: ['json'], writeFormats: ['json'], wantCycloneDx: false });
    assert.deepEqual(splitCycloneDx(undefined), { formats: ['json'], writeFormats: ['json'], wantCycloneDx: false });
    assert.deepEqual(resolveOut('a/b.cdx.json', null), { outDir: null, sbomPath: 'a/b.cdx.json' });
    assert.deepEqual(resolveOut('a/dir', null), { outDir: 'a/dir', sbomPath: null });
    assert.deepEqual(resolveOut(null, 'a/dir'), { outDir: 'a/dir', sbomPath: null }, '--out-dir is the one directory flag');
  });

  it('writes a validated CycloneDX 1.6 file with the vendor components, end to end', () => {
    const root = makeTempDir('gt-wpdd-'); const out = path.join(makeTempDir('gt-wpdd-out-'), 'plug.cdx.json');
    pluginTree(root, { installed: V2 });
    const res = runPackAudit([root, '--profile=tech-dd-license', '--format=cyclonedx', `--out=${out}`]);
    assert.equal(res.error, null, res.error);
    const bom = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(bom.specVersion, '1.6');
    assert.ok(bom.components.some((c) => c.purl === 'pkg:composer/acme/lib@1.2.0'));
    assert.equal(res.report.sbom.components, bom.components.length);
    assert.deepEqual(Object.keys(res.artifacts), ['cyclonedx'], '--out x.json writes only the SBOM file (back-compat)');
    assert.equal(res.report.sbom.validation.errors, 0);
    assert.equal(res.report.coverage.codeFilesNotRead, 0);
    assert.equal(res.report.remediationEstimate.estimate, true);
  });

  it('control: a pack that makes no SBOM is NOT CHECKED, never an empty file', () => {
    assert.equal(prepareCycloneDx({ reports: {} }).ok, false);
    const root = makeTempDir('gt-wpdd-'); pluginTree(root);
    const res = runPackAudit([root, '--profile=wordpress-agency', '--format=cyclonedx', `--out-dir=${makeTempDir('gt-wpdd-out-')}`]);
    assert.equal(res.verdict, 'NOT CHECKED');
    assert.match(res.error, /built no CycloneDX SBOM/);
  });
});

describe('composer replace / provide are never dropped silently', () => {
  const LOCK = JSON.stringify({ packages: [{ name: 'acme/fork', version: '1.0.0', replace: { 'acme/orig': '*' }, provide: { 'psr/log-implementation': '1.0' } }, { name: 'acme/plain', version: '2.0.0' }], 'packages-dev': [] });

  it('a lock package that replaces or provides another name is a NOT CHECKED note naming it', () => {
    const notes = composerSubstitutionNotes({ 'v/composer.lock': LOCK });
    assert.equal(notes.length, 1);
    assert.match(notes[0].reason, /acme\/fork \(replaces acme\/orig, provides psr\/log-implementation\)/);
    assert.equal(notes[0].file, 'v/composer.lock');
  });

  it('installed.json replace/provide survive the synthetic lock, and the graph carries the note', () => {
    const text = installedToLockText(JSON.stringify([{ name: 'acme/fork', version: '1', license: ['MIT'], replace: { 'acme/orig': 'self.version' } }]));
    assert.match(composerSubstitutionNotes({ 'v/composer.lock': text })[0].reason, /replaces acme\/orig/);
  });

  it('the root composer.json is read too', () => {
    const notes = composerSubstitutionNotes({ 'composer.json': '{"name":"me/p","replace":{"old/p":"self.version"}}' });
    assert.match(notes[0].reason, /me\/p \(replaces old\/p\)/);
  });

  it('control: packages that declare neither produce no note', () => {
    assert.deepEqual(composerSubstitutionNotes({ 'v/composer.lock': JSON.stringify({ packages: [{ name: 'a/b', version: '1' }] }), 'composer.json': '{"name":"x/y"}' }), []);
  });

  it('end to end: the pack run lists the note in not-checked', () => {
    const root = makeTempDir('gt-wpdd-');
    pluginTree(root, { installed: [{ name: 'acme/fork', version: '1.0.0', license: ['MIT'], provide: { 'psr/log-implementation': '1.0' } }] });
    const res = runPackAudit([root, '--profile=tech-dd-license']);
    assert.ok(JSON.stringify(res.report).includes('provides psr/log-implementation'));
  });
});

describe('installed.php dev_requirement maps to the optional scope', () => {
  const php = (dev) => `<?php return array(\n    'versions' => array(\n        'acme/tool' => array(\n            'pretty_version' => '1.0.0',\n            'dev_requirement' => ${dev},\n            'replaced' => array(0 => 'old/tool'),\n        ),\n    ),\n);\n`;

  it('dev_requirement true lands in packages-dev and is a dev (optional) package', () => {
    const lock = JSON.parse(installedPhpToLockText(php('true')));
    assert.deepEqual([lock.packages.length, lock['packages-dev'].length], [0, 1]);
    assert.deepEqual(lock['packages-dev'][0].replace, { 'old/tool': '*' });
    assert.equal(analyzeLockfileContents({ 'v/composer.lock': installedPhpToLockText(php('true')) }, { includeDevLicenses: true }).packages[0].dev, true);
  });

  it('control: dev_requirement false stays a runtime package', () => {
    const g = analyzeLockfileContents({ 'v/composer.lock': installedPhpToLockText(php('false')) }, {});
    assert.equal(g.packages[0].dev, false);
  });
});

describe('lazy collectRepoFiles holds one file at a time', () => {
  const tree = () => { const r = makeTempDir('gt-wpdd-'); write(r, 'a.php', '<?php // a'); write(r, 'b.php', '<?php // b'); return r; };

  it('lazy entries read the same text as eager ones, on access', () => {
    const r = tree();
    const eager = collectRepoFiles(r, { extensions: ['.php'] });
    const lazy = collectRepoFiles(r, { extensions: ['.php'], lazy: true });
    assert.deepEqual(lazy.map((f) => [f.relPath, f.content]), eager.map((f) => [f.relPath, f.content]));
    assert.ok(Object.getOwnPropertyDescriptor(lazy[0], 'content').get, 'content is a getter, not a held string');
  });

  it('control: a file that vanishes before it is read is null, and an oversize file is still refused at the walk', () => {
    const r = tree(); const notChecked = [];
    const lazy = collectRepoFiles(r, { extensions: ['.php'], lazy: true, maxBytes: 100, notChecked });
    fs.rmSync(path.join(r, 'a.php'));
    assert.equal(lazy.find((f) => f.relPath === 'a.php').content, null);
    write(r, 'big.php', 'x'.repeat(500));
    const again = []; collectRepoFiles(r, { extensions: ['.php'], lazy: true, maxBytes: 100, notChecked: again });
    assert.match(again[0].reason, /exceeds 100 byte cap/);
  });
});

describe('test and fixture manifests are not SBOM components', () => {
  const pkg = (n) => `{"name":"${n}","version":"1.0.0","license":"MIT"}`;
  const names = (root) => Object.values(collectVendorManifests(root).files).join('');

  it('a node_modules under a test/fixture path is skipped; a shipped one is kept', () => {
    const r = makeTempDir('gt-wpdd-');
    write(r, 'src/__tests__/fixtures/x/node_modules/fixture-pkg/package.json', pkg('fixture-pkg'));
    write(r, 'plug/node_modules/shipped-pkg/package.json', pkg('shipped-pkg'));
    assert.ok(!names(r).includes('fixture-pkg'));
    assert.ok(names(r).includes('shipped-pkg'));
  });

  it('a playground proven a harness by its own test files is skipped; one holding no tests is kept', () => {
    const r = makeTempDir('gt-wpdd-');
    write(r, 'playground/app/node_modules/play-pkg/package.json', pkg('play-pkg'));
    write(r, 'playground/app/app.spec.ts', 'it("x", () => {});');
    assert.ok(!names(r).includes('play-pkg'));
    const k = makeTempDir('gt-wpdd-');
    write(k, 'playground/app/node_modules/play-pkg/package.json', pkg('play-pkg'));
    assert.ok(names(k).includes('play-pkg'), 'control: with no test evidence it is application code');
  });
});
