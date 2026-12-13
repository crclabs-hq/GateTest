'use strict';
/**
 * `gatetest audit <kind>` (ADR-035 stage 4): registry completeness, argument
 * normalisation into three different CLIs' own flags, the unknown-kind and
 * missing-input answers (exit 3, "not checked"), and the paid-pack gate.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { AUDITORS, EXCLUDED, FORMATS, formatsFor } = require('../src/core/audit-registry');
const door = require('../src/core/audit-front-door');
const { entitlementForPackId } = require('../src/core/paid-packs');
const { entitledEnv } = require('./helpers/entitled-env');

const ROOT = path.join(__dirname, '..');
const GATETEST = path.join(ROOT, 'bin', 'gatetest.js');
const base = (f) => f.replace(/\.m?js$/, '');

function fixture() {
  const dir = makeTempDir('gt-audit-door-');
  fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "aws_s3_bucket" "b" {\n  acl = "public-read"\n}\n');
  return dir;
}

async function capture(fn) {
  const out = []; const err = [];
  const o = process.stdout.write; const e = process.stderr.write;
  process.stdout.write = (c) => { out.push(String(c)); return true; };
  process.stderr.write = (c) => { err.push(String(c)); return true; };
  try { return { code: await fn(), out: out.join(''), err: err.join('') }; } finally { process.stdout.write = o; process.stderr.write = e; }
}

describe('registry completeness', () => {
  const scripts = fs.readdirSync(path.join(ROOT, 'bin')).filter((f) => /^gatetest.*\.m?js$/.test(f)).map(base);
  const registered = new Set(AUDITORS.map((e) => e.script));

  it('every bin/gatetest-*.js script is registered or excluded with a reason', () => {
    for (const s of scripts) {
      const excluded = Object.prototype.hasOwnProperty.call(EXCLUDED, s);
      assert.ok(registered.has(s) || excluded, `${s} is neither registered in audit-registry.js nor in EXCLUDED`);
      assert.ok(!(registered.has(s) && excluded), `${s} is both registered and excluded`);
      if (excluded) assert.ok(String(EXCLUDED[s]).length > 8, `${s} needs a real exclusion reason`);
    }
  });

  it('every *-audit script is covered', () => {
    for (const s of scripts.filter((n) => /-audit$/.test(n))) assert.ok(registered.has(s) || EXCLUDED[s], s);
  });

  it('registry and exclusions name only scripts that exist, and kinds are unique', () => {
    for (const s of [...registered, ...Object.keys(EXCLUDED)]) assert.ok(scripts.includes(s), `${s} has no bin script`);
    const kinds = AUDITORS.map((e) => e.kind);
    assert.strictEqual(new Set(kinds).size, kinds.length);
    for (const p of door.listPacks()) assert.ok(!kinds.includes(p.kind), `pack ${p.kind} collides with an auditor kind`);
  });

  it('CONTROL: a script absent from both lists would be caught', () => {
    assert.ok(!registered.has('gatetest-not-a-real-audit') && !EXCLUDED['gatetest-not-a-real-audit']);
  });

  it('--list is derived from the registry and the packs on disk', () => {
    const kinds = door.listKinds().map((k) => k.kind);
    for (const e of AUDITORS) assert.ok(kinds.includes(e.kind), e.kind);
    for (const p of door.listPacks()) assert.ok(kinds.includes(p.kind), p.kind);
    assert.ok(door.listPacks().length >= 8, 'the checkout ships its packs');
    assert.match(door.formatList(), new RegExp(`^${kinds.length} audit kinds:`));
  });

  it('--list prints a NOT CHECKED note and no pack when none are on disk', () => {
    const empty = makeTempDir('gt-audit-nopacks-');
    const text = door.formatList(empty);
    assert.match(text, /NOT CHECKED: no audit packs are shipped/);
    assert.ok(!text.includes('[pack]'));
  });
});

describe('argument normalisation', () => {
  const dir = fixture();
  const plan = (argv) => door.planAudit(door.parseArgs(argv));

  it('target style (iam): --target, --format, --out', () => {
    const p = plan(['iam', dir, '--format', 'sarif', '--out', 'r.sarif']);
    assert.ok(p.ok);
    assert.deepStrictEqual(p.args, ['--target', dir, '--format', 'sarif', '--out', path.resolve('r.sarif')]);
    assert.ok(p.script.endsWith('gatetest-iam-audit.js'));
  });

  it('target style maps cyclonedx to the cbom auditor\'s own format name', () => {
    assert.deepStrictEqual(plan(['cbom', dir, '--format=cyclonedx']).args, ['--target', dir, '--format', 'cbom']);
  });

  it('dirjson style (iac): --dir with --json, and --out passes through', () => {
    assert.deepStrictEqual(plan(['iac', dir]).args, ['--dir', dir, '--json']);
    assert.deepStrictEqual(plan(['iac', dir, '--out', 'o.json']).args, ['--dir', dir, '--json', '--out', path.resolve('o.json')]);
  });

  it('dir style (webhook): sarif goes to --sarif <file> and needs --out', () => {
    assert.deepStrictEqual(plan(['webhook', dir, '--format', 'sarif', '--out', 'w.sarif']).args, ['--dir', dir, '--sarif', path.resolve('w.sarif')]);
    const missing = plan(['webhook', dir, '--format', 'sarif']);
    assert.strictEqual(missing.ok, false);
    assert.strictEqual(missing.exitCode, 3);
    assert.match(missing.message, /^NOT CHECKED: .*--out/);
  });

  it('spec style (api) takes the spec file as --spec', () => {
    const spec = path.join(makeTempDir('gt-audit-spec-'), 'api.json');
    fs.writeFileSync(spec, '{}');
    assert.deepStrictEqual(plan(['api', spec]).args, ['--spec', spec, '--json']);
  });

  it('plugin style (wp-certify): --plugin-dir, and --out is written by the front door', () => {
    const out = path.join(makeTempDir('gt-audit-wp-'), 'cert.json');
    const p = plan(['wp-certify', dir, '--out', out]);
    assert.deepStrictEqual(p.args, ['--plugin-dir', dir, '--json']);
    assert.strictEqual(p.captureTo, out);
  });

  it('a format the auditor does not emit is NOT CHECKED, never silently another format', () => {
    const p = plan(['iac', dir, '--format', 'md']);
    assert.strictEqual(p.ok, false);
    assert.strictEqual(p.exitCode, 3);
    assert.match(p.message, /does not emit md/);
  });

  it('every directory-input entry plans its default format for a real path', () => {
    for (const e of AUDITORS) {
      if (e.style === 'spec' || e.style === 'file') continue;
      const p = door.planAudit({ kind: e.kind, input: e.style === 'target' ? undefined : dir, format: null, out: null });
      assert.ok(p.ok, `${e.kind}: ${p.message}`);
      assert.ok(formatsFor(e).every((f) => FORMATS.includes(f)), e.kind);
    }
  });

  it('end to end: the IaC auditor through the front door returns its own report', () => {
    const r = spawnSync(process.execPath, [GATETEST, 'audit', 'iac', dir], { encoding: 'utf8' });
    assert.notStrictEqual(r.status, 3, r.stderr);
    assert.strictEqual(JSON.parse(r.stdout).predicateType, 'https://gatetest.io/attestations/iac-policy-suite/v1');
  });
});

describe('unknown kind and missing input exit 3 (not checked)', () => {
  it('unknown kind', async () => {
    const r = await capture(() => door.runAudit(['no-such-kind', '.']));
    assert.strictEqual(r.code, 3);
    assert.match(r.err, /^NOT CHECKED: unknown audit kind "no-such-kind"/);
    assert.strictEqual(r.out, '');
  });

  it('no kind at all', async () => {
    const r = await capture(() => door.runAudit([]));
    assert.strictEqual(r.code, 3);
    assert.match(r.err, /no audit kind given/);
  });

  it('missing input path, and an input that does not exist', async () => {
    assert.strictEqual((await capture(() => door.runAudit(['iac']))).code, 3);
    const r = await capture(() => door.runAudit(['iac', path.join(ROOT, 'no-such-dir-xyz')]));
    assert.strictEqual(r.code, 3);
    assert.match(r.err, /does not exist/);
  });

  it('a bad option and a bad format', async () => {
    assert.strictEqual((await capture(() => door.runAudit(['iac', '.', '--bogus']))).code, 3);
    assert.strictEqual((await capture(() => door.runAudit(['iac', '.', '--format', 'xml']))).code, 3);
  });

  it('CONTROL: --list with a real registry exits 0', async () => {
    assert.strictEqual((await capture(() => door.runAudit(['--list']))).code, 0);
  });
});

describe('paid-pack gate (PAID_PACKS)', () => {
  const PACK = 'compliance-posture';
  const paid = Object.freeze({ [PACK]: entitlementForPackId(PACK) });
  const dir = fixture();

  it('a paid pack without its entitlement is NOT CHECKED, exit 3, and runs nothing', async () => {
    const r = await capture(() => door.runAudit([PACK, dir], { paidPacks: paid, entitlements: new Set() }));
    assert.strictEqual(r.code, 3);
    assert.match(r.err, /^NOT CHECKED: the compliance-posture audit pack needs a GateTest licence key/);
    assert.strictEqual(r.out, '');
  });

  it('CONTROL: the same pack with the entitlement runs and prints a report', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, entitledEnv(PACK)); // the pack's own child CLI re-checks the entitlement from the environment
    let r;
    try { r = await capture(() => door.runAudit([PACK, dir], { paidPacks: paid, entitlements: new Set([paid[PACK]]) })); } finally { for (const k of Object.keys(entitledEnv(PACK))) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
    assert.notStrictEqual(r.code, 3, r.err);
    assert.strictEqual(JSON.parse(r.out).verdict, 'NOT_CHECKED', 'the pack ran (no posture artifacts in the fixture) and printed its own report');
  });

  it('CONTROL: a pack that is not in the registry is never gated; a listed pack with no entitlement is NOT CHECKED', async () => {
    assert.deepStrictEqual(await door.checkPaidGate('no-such-pack'), { ok: true });
    assert.strictEqual((await door.checkPaidGate(PACK, { env: {} })).ok, false);
  });

  it('a key that could not be verified leaves the pack NOT CHECKED', async () => {
    const res = await door.checkPaidGate(PACK, { paidPacks: paid, env: { GATETEST_API_KEY: 'gtmcp_x' }, fetch: async () => { throw new Error('offline'); } });
    assert.strictEqual(res.ok, false);
    assert.match(res.message, /^NOT CHECKED: the compliance-posture audit pack/);
  });
});

describe('quarantined synthetic-only compliance auditors', () => {
  const QUARANTINED = Object.freeze([
    { kind: 'ai-act', script: 'gatetest-ai-act-audit' },
    { kind: 'dora', script: 'gatetest-dora-audit' },
    { kind: 'hipaa', script: 'gatetest-hipaa-audit' },
    { kind: 'iso27001', script: 'gatetest-iso27001-audit' },
    { kind: 'nis2', script: 'gatetest-nis2-audit' },
    { kind: 'pci-dss', script: 'gatetest-pci-v4-audit' },
    { kind: 'ssdf', script: 'gatetest-ssdf-audit' },
  ]);
  const dir = fixture();

  it('none of the 7 synthetic-only compliance auditors are registered or listed by --list', () => {
    const registeredKinds = new Set(AUDITORS.map((e) => e.kind));
    const listedKinds = new Set(door.listKinds().map((k) => k.kind));
    const listText = door.formatList();
    for (const { kind, script } of QUARANTINED) {
      assert.strictEqual(registeredKinds.has(kind), false, `${kind} must stay quarantined out of AUDITORS`);
      assert.strictEqual(listedKinds.has(kind), false, `${kind} must not appear in listKinds()`);
      assert.doesNotMatch(listText, new RegExp(`^\\s+${kind}\\s`, 'm'));
      assert.match(String(EXCLUDED[script] || ''), /^quarantined:/, `${script} must be recorded in EXCLUDED with a quarantined reason`);
    }
  });

  it('running any quarantined kind through the front door exits 3 with NOT CHECKED', async () => {
    for (const { kind } of QUARANTINED) {
      const r = await capture(() => door.runAudit([kind, dir]));
      assert.strictEqual(r.code, 3, `${kind} must exit 3`);
      assert.match(r.err, new RegExp(`^NOT CHECKED: unknown audit kind "${kind}"`));
      assert.strictEqual(r.out, '');
    }
  });

  it('CONTROL: real registered auditors remain listed and plannable', () => {
    const listedKinds = new Set(door.listKinds().map((k) => k.kind));
    assert.strictEqual(listedKinds.has('iac'), true);
    assert.strictEqual(listedKinds.has('cbom'), true);
    const p = door.planAudit(door.parseArgs(['iac', dir]));
    assert.strictEqual(p.ok, true);
  });
});

describe('pack cyclonedx format and --out / --out-dir handling', () => {
  function techDdFixture() {
    const dir = makeTempDir('gt-audit-techdd-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'clean-sample',
      version: '1.0.0',
      license: 'MIT',
      dependencies: { 'tiny-mit': '1.0.0' },
    }, null, 2));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
      name: 'clean-sample',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'clean-sample', version: '1.0.0', license: 'MIT', dependencies: { 'tiny-mit': '1.0.0' } },
        'node_modules/tiny-mit': { version: '1.0.0', license: 'MIT' },
      },
    }, null, 2));
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = function add(a, b) { return a + b; };\n');
    return dir;
  }

  it('allows --format=cyclonedx for packs declaring cyclonedx in reportTemplates and rejects others', () => {
    const dir = techDdFixture();
    const okPlan = door.planAudit(door.parseArgs(['tech-dd-license', dir, '--format=cyclonedx']));
    assert.strictEqual(okPlan.ok, true, okPlan.message);
    assert.strictEqual(okPlan.fmt, 'cyclonedx');
    assert.strictEqual(okPlan.pack, 'tech-dd-license');

    // CONTROL: a pack without cyclonedx in pack.json reportTemplates is NOT CHECKED (exit 3)
    const denied = door.planAudit(door.parseArgs(['compliance-posture', dir, '--format=cyclonedx']));
    assert.strictEqual(denied.ok, false);
    assert.strictEqual(denied.exitCode, 3);
    assert.match(denied.message, /^NOT CHECKED: .*cyclonedx/);

    // Case-insensitive template matching & --out-dir rejected on non-pack auditors
    assert.ok(door.packFormatsFor({ reportTemplates: ['CycloneDX'] }).includes('cyclonedx'));
    const auditorOutDir = door.planAudit(door.parseArgs(['iac', dir, '--out-dir', dir]));
    assert.strictEqual(auditorOutDir.ok, false);
    assert.strictEqual(auditorOutDir.exitCode, 3);
    assert.match(auditorOutDir.message, /^NOT CHECKED: .*--out-dir/);
  });

  it('parses --out-dir and resolves directory vs file targets without EISDIR', () => {
    const existingDir = makeTempDir('gt-out-existing-');
    const dirNamedJson = makeTempDir('gt-out-dir-json-');
    const weirdDir = path.join(dirNamedJson, 'folder.json');
    fs.mkdirSync(weirdDir);

    const parsed = door.parseArgs(['tech-dd-license', existingDir, '--format=cyclonedx', '--out-dir', existingDir]);
    assert.strictEqual(parsed.outDir, existingDir);

    assert.deepStrictEqual(
      door.resolvePackOutTarget('cyclonedx', { out: path.join(existingDir, 'new-dir') }),
      { destDir: path.join(existingDir, 'new-dir'), destFile: null },
    );
    assert.deepStrictEqual(
      door.resolvePackOutTarget('cyclonedx', { out: existingDir }),
      { destDir: existingDir, destFile: null },
    );
    assert.deepStrictEqual(
      door.resolvePackOutTarget('cyclonedx', { out: weirdDir }),
      { destDir: weirdDir, destFile: null },
    );
    assert.deepStrictEqual(
      door.resolvePackOutTarget('cyclonedx', { out: path.join(existingDir, 'sbom.cdx.json') }),
      { destDir: null, destFile: path.join(existingDir, 'sbom.cdx.json') },
    );
    assert.deepStrictEqual(
      door.resolvePackOutTarget('json', { out: existingDir }),
      { destDir: existingDir, destFile: null },
    );
    assert.deepStrictEqual(
      door.resolvePackOutTarget('json', { out: path.join(existingDir, 'out.json') }),
      { destDir: null, destFile: path.join(existingDir, 'out.json') },
    );
  });

  it('writes sbom.cdx.json, dossier.md, dossier.html, and dossier.json into --out <dir> and --out-dir <dir>', () => {
    const ENV = { ...process.env, ...entitledEnv('tech-dd-license') };
    const repo = techDdFixture();
    const parent = makeTempDir('gt-techdd-out-');
    const newDir = path.join(parent, 'dd-new');
    const existingDir = path.join(parent, 'dd-existing');
    const outDirFlag = path.join(parent, 'dd-outdir');
    const fileTarget = path.join(parent, 'single', 'custom.cdx.json');
    const jsonDir = path.join(parent, 'json-existing');
    fs.mkdirSync(existingDir);
    fs.mkdirSync(jsonDir);

    for (const [args, targetDir] of [
      [['audit', 'tech-dd-license', repo, '--format=cyclonedx', '--out', newDir], newDir],
      [['audit', 'tech-dd-license', repo, '--format=cyclonedx', '--out', existingDir], existingDir],
      [['audit', 'tech-dd-license', repo, '--format=cyclonedx', '--out-dir', outDirFlag], outDirFlag],
    ]) {
      const r = spawnSync(process.execPath, [GATETEST, ...args], { encoding: 'utf8', timeout: 30000, env: ENV });
      assert.strictEqual(r.status, 0, `${args.join(' ')}: ${r.stderr}\n${r.stdout}`);
      for (const name of ['sbom.cdx.json', 'dossier.md', 'dossier.html', 'dossier.json']) {
        const full = path.join(targetDir, name);
        assert.ok(fs.existsSync(full), `expected ${name} in ${targetDir}`);
        assert.ok(fs.statSync(full).size > 0, `expected non-empty ${name}`);
      }
      const sbom = JSON.parse(fs.readFileSync(path.join(targetDir, 'sbom.cdx.json'), 'utf8'));
      assert.strictEqual(sbom.bomFormat, 'CycloneDX');
      assert.strictEqual(sbom.specVersion, '1.6');
    }

    const rFile = spawnSync(process.execPath, [GATETEST, 'audit', 'tech-dd-license', repo, '--format=cyclonedx', '--out', fileTarget], { encoding: 'utf8', timeout: 30000, env: ENV });
    assert.strictEqual(rFile.status, 0, `${rFile.stderr}\n${rFile.stdout}`);
    assert.strictEqual(JSON.parse(fs.readFileSync(fileTarget, 'utf8')).specVersion, '1.6');

    const rStdout = spawnSync(process.execPath, [GATETEST, 'audit', 'tech-dd-license', repo, '--format=cyclonedx'], { encoding: 'utf8', timeout: 30000, env: ENV });
    assert.strictEqual(rStdout.status, 0, `${rStdout.stderr}\n${rStdout.stdout}`);
    assert.strictEqual(JSON.parse(rStdout.stdout).bomFormat, 'CycloneDX');
    assert.strictEqual(JSON.parse(rStdout.stdout).specVersion, '1.6');

    const rJsonDir = spawnSync(process.execPath, [GATETEST, 'audit', 'tech-dd-license', repo, '--format=json', '--out', jsonDir], { encoding: 'utf8', timeout: 30000, env: ENV });
    assert.strictEqual(rJsonDir.status, 0, `${rJsonDir.stderr}\n${rJsonDir.stdout}`);
    assert.ok(fs.existsSync(path.join(jsonDir, 'report.json')), 'expected report.json in existing directory without EISDIR');

    const trailingDir = path.join(parent, 'json-trailing');
    const rJsonTrail = spawnSync(process.execPath, [GATETEST, 'audit', 'tech-dd-license', repo, '--format=json', '--out', `${trailingDir}${path.sep}`], { encoding: 'utf8', timeout: 30000, env: ENV });
    assert.strictEqual(rJsonTrail.status, 0, `${rJsonTrail.stderr}\n${rJsonTrail.stdout}`);
    assert.ok(fs.existsSync(path.join(trailingDir, 'report.json')), 'expected report.json in trailing-sep dir without EISDIR');

    // CONTROL: --out-dir pointing at an existing regular file exits 3 (NOT CHECKED)
    const badOutDir = path.join(parent, 'not-a-dir.txt');
    fs.writeFileSync(badOutDir, 'x');
    const rBad = spawnSync(process.execPath, [GATETEST, 'audit', 'tech-dd-license', repo, '--format=cyclonedx', '--out-dir', badOutDir], { encoding: 'utf8', timeout: 30000, env: ENV });
    assert.strictEqual(rBad.status, 3);
    assert.match(rBad.stderr, /^NOT CHECKED:/);
  });

  it('package.json ships compiled dist/, tech-dd-license pack, synced lib/rule-standing.json (never website/ or raw src/), and gatetest-audit bin', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.bin['gatetest-audit'], 'dist/gatetest-audit.js');
    assert.ok(pkg.files.includes('dist/'));
    assert.ok(pkg.files.includes('packs/tech-dd-license/'));
    assert.ok(pkg.files.includes('lib/*.json') || pkg.files.includes('lib/rule-standing.json'));
    assert.ok(!pkg.files.some((f) => f.startsWith('website')), 'website/ must not be listed in package.json files');
    assert.ok(!pkg.files.some((f) => f === 'src' || f === 'src/' || f.startsWith('src/')), 'raw src/ must not be listed in package.json files');
    assert.strictEqual(
      fs.readFileSync(path.join(ROOT, 'lib', 'rule-standing.json'), 'utf8'),
      fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8'),
    );
  });
});
