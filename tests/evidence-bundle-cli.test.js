'use strict';

const { describe, test, expect, beforeEach, afterEach, spyOn, mock } = require('./helpers/bun-compat');
const fs = require('fs');
const os = require('os');
const path = require('path');

const attestation = require('../src/core/merge-attestation');
const bundle = require('../src/core/evidence-bundle');
const verifier = require('../src/core/evidence-bundle-verify');

const CLI_PATH = require.resolve('../src/core/evidence-bundle-cli');

let tmp;
let stdout;
let stderr;
let keygen;
let build;
let verify;
let main;

function writeFile(name, content) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, content);
  return file;
}

const printed = () => stdout.mock.calls.map((c) => String(c[0])).join('');
const errors = () => stderr.mock.calls.map((c) => String(c[0])).join('\n');

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-cli-'));

  keygen = spyOn(attestation, 'generateAttestationKeypair').mockImplementation(() => ({
    privateKeyPem: 'EPHEMERAL-PRIVATE',
    publicKeyPem: 'EPHEMERAL-PUBLIC',
  }));
  build = spyOn(bundle, 'buildEvidenceBundle').mockImplementation(() => ({
    manifest: { artifacts: [{}, {}], notChecked: {} },
  }));
  verify = spyOn(verifier, 'verifyEvidenceBundle').mockImplementation(() => ({
    ok: true,
    reason: 'signature and digests match',
  }));

  // The CLI destructures its dependencies at load time, so load it after spying.
  delete require.cache[CLI_PATH];
  ({ main } = require(CLI_PATH));

  stdout = spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  mock.restore();
  delete require.cache[CLI_PATH];
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('evidence-bundle verify', () => {
  test.each([
    ['no directory', ['verify']],
    ['a flag in place of the directory', ['verify', '--pubkey', 'key.pem']],
    ['no --pubkey', ['verify', 'some-dir']],
    ['--pubkey without a value', ['verify', 'some-dir', '--pubkey']],
  ])('prints usage and returns 2 with %s', async (_label, args) => {
    expect(await main(args)).toBe(2);
    expect(errors()).toContain('usage: gatetest evidence-bundle');
    expect(verify).not.toHaveBeenCalled();
  });

  test('returns 0 and reports VERIFIED, passing the public key contents', async () => {
    const pub = writeFile('pub.pem', 'PUBLIC-PEM');

    expect(await main(['verify', 'bundle-dir', '--pubkey', pub])).toBe(0);
    expect(verify).toHaveBeenCalledWith('bundle-dir', 'PUBLIC-PEM');
    expect(printed()).toBe('VERIFIED: signature and digests match\n');
  });

  test('returns 1 and reports NOT VERIFIED on failure', async () => {
    verify.mockImplementation(() => ({ ok: false, status: 'failed', reason: 'digest mismatch' }));
    const pub = writeFile('pub.pem', 'PUBLIC-PEM');

    expect(await main(['verify', 'bundle-dir', '--pubkey', pub])).toBe(1);
    expect(printed()).toBe('NOT VERIFIED: digest mismatch\n');
  });

  test('distinguishes NOT CHECKED from NOT VERIFIED and still returns 1', async () => {
    verify.mockImplementation(() => ({ ok: false, status: 'not-checked', reason: 'no signature' }));
    const pub = writeFile('pub.pem', 'PUBLIC-PEM');

    expect(await main(['verify', 'bundle-dir', '--pubkey', pub])).toBe(1);
    expect(printed()).toBe('NOT CHECKED: no signature\n');
  });

  test('lists unchecked sections even when the bundle verifies', async () => {
    verify.mockImplementation(() => ({
      ok: true,
      reason: 'ok',
      notChecked: { sbom: { reason: 'no lockfile' } },
    }));
    const pub = writeFile('pub.pem', 'PUBLIC-PEM');

    expect(await main(['verify', 'bundle-dir', '--pubkey', pub])).toBe(0);
    expect(printed()).toBe('VERIFIED: ok\n  NOT CHECKED sbom: no lockfile\n');
  });

  test('returns 2 when the public key file cannot be read', async () => {
    const missing = path.join(tmp, 'missing.pem');

    expect(await main(['verify', 'bundle-dir', '--pubkey', missing])).toBe(2);
    expect(errors()).toContain('evidence-bundle: ');
    expect(errors()).toContain('ENOENT');
    expect(verify).not.toHaveBeenCalled();
  });
});

describe('evidence-bundle build', () => {
  test.each([
    ['no arguments', []],
    ['only --report', ['--report', 'report.json']],
    ['only --out', ['--out', 'bundle']],
  ])('prints usage and returns 2 with %s', async (_label, args) => {
    expect(await main(args)).toBe(2);
    expect(errors()).toContain('usage: gatetest evidence-bundle');
    expect(build).not.toHaveBeenCalled();
  });

  test('uses an ephemeral key and writes the public key beside the bundle', async () => {
    const report = writeFile('report.json', JSON.stringify({ status: 'passed' }));
    const out = path.join(tmp, 'bundle');

    expect(await main(['--report', report, '--out', out])).toBe(0);
    expect(keygen).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledWith({ status: 'passed' }, {
      outDir: out,
      privateKeyPem: 'EPHEMERAL-PRIVATE',
      projectRoot: undefined,
      advisories: undefined,
    });
    expect(fs.readFileSync(`${out}.pub.pem`, 'utf8')).toBe('EPHEMERAL-PUBLIC');
    expect(printed()).toContain(`evidence bundle written: ${out} (2 artifacts)\n`);
    expect(printed()).toContain(`public key: ${out}.pub.pem`);
  });

  test('uses a supplied key, project and advisories without writing a public key', async () => {
    const report = writeFile('report.json', '{}');
    const key = writeFile('private.pem', 'SUPPLIED-PRIVATE');
    const advisories = writeFile('advisories.json', JSON.stringify([{ id: 'ADV-1' }]));
    const out = path.join(tmp, 'bundle');

    const code = await main([
      '--report', report, '--out', out, '--key', key,
      '--project', tmp, '--advisories', advisories,
    ]);

    expect(code).toBe(0);
    expect(keygen).not.toHaveBeenCalled();
    expect(build).toHaveBeenCalledWith({}, {
      outDir: out,
      privateKeyPem: 'SUPPLIED-PRIVATE',
      projectRoot: tmp,
      advisories: [{ id: 'ADV-1' }],
    });
    expect(fs.existsSync(`${out}.pub.pem`)).toBe(false);
    expect(printed()).not.toContain('ephemeral signing key');
  });

  test('lists the sections the manifest marks as not checked', async () => {
    build.mockImplementation(() => ({
      manifest: { artifacts: [], notChecked: { advisories: { reason: 'none supplied' } } },
    }));
    const report = writeFile('report.json', '{}');

    expect(await main(['--report', report, '--out', path.join(tmp, 'bundle')])).toBe(0);
    expect(printed()).toContain('  NOT CHECKED advisories: none supplied\n');
  });

  test('returns 2 for a report that is not valid JSON', async () => {
    const report = writeFile('report.json', '{not json');

    expect(await main(['--report', report, '--out', path.join(tmp, 'bundle')])).toBe(2);
    expect(errors()).toContain('evidence-bundle: ');
    expect(build).not.toHaveBeenCalled();
  });

  test('returns 2 for advisories that are not valid JSON', async () => {
    const report = writeFile('report.json', '{}');
    const advisories = writeFile('advisories.json', 'nope{');

    const code = await main([
      '--report', report, '--out', path.join(tmp, 'bundle'), '--advisories', advisories,
    ]);

    expect(code).toBe(2);
    expect(build).not.toHaveBeenCalled();
  });

  test('returns 2 and writes no public key when building fails', async () => {
    build.mockImplementation(() => {
      throw new Error('output directory not empty');
    });
    const report = writeFile('report.json', '{}');
    const out = path.join(tmp, 'bundle');

    expect(await main(['--report', report, '--out', out])).toBe(2);
    expect(errors()).toContain('evidence-bundle: output directory not empty');
    expect(fs.existsSync(`${out}.pub.pem`)).toBe(false);
    expect(printed()).toBe('');
  });
});
