'use strict';

const { describe, test, expect, beforeEach, afterEach, spyOn } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Swap in a fake certifier only while loading the module under test, then restore
// the cache so other test files still get the real certifier.
const certifierPath = require.resolve('../core/wp-release-certifier');
const presubmitPath = require.resolve('../core/wp-presubmit');
const calls = [];
let certify;

const savedCertifier = require.cache[certifierPath];
const savedPresubmit = require.cache[presubmitPath];
delete require.cache[presubmitPath];
require.cache[certifierPath] = {
  id: certifierPath,
  filename: certifierPath,
  loaded: true,
  exports: {
    certifyWordPressPlugin(dir, opts) {
      // Snapshot the directory now: unpacked zips are removed after this returns.
      calls.push({ dir, opts, entries: fs.readdirSync(dir).sort() });
      return certify(dir, opts);
    },
  },
};
const { PRESUBMIT_SCHEMA, EXIT_CODES, runWpPresubmit, main } = require('../core/wp-presubmit');
if (savedCertifier) require.cache[certifierPath] = savedCertifier;
else delete require.cache[certifierPath];
if (savedPresubmit) require.cache[presubmitPath] = savedPresubmit;
else delete require.cache[presubmitPath];

const hasUnzip = spawnSync('unzip', ['-v']).status === 0;
const isWindows = process.platform === 'win32';

function passing() {
  return { verdict: 'PASSED', summary: { phpFiles: 1, blocking: 0, advisory: 0, notChecked: 0 } };
}

function finding(ruleId) {
  return { ruleId, file: 'plugin.php', line: 7, message: ruleId + ' message', remediation: 'fix it', internal: 'drop me' };
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Minimal uncompressed zip writer, so the tests do not need the `zip` binary.
function writeZip(zipPath, files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(content);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);

    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(zipPath, Buffer.concat([...locals, directory, end]));
}

let tmp;
let pluginDir;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-presubmit-test-'));
  pluginDir = path.join(tmp, 'my-plugin');
  fs.mkdirSync(pluginDir);
  fs.writeFileSync(path.join(pluginDir, 'plugin.php'), '<?php');
  calls.length = 0;
  certify = passing;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('constants', () => {
  test('exposes the schema id and the exit code for each verdict', () => {
    expect(PRESUBMIT_SCHEMA).toBe('gatetest/wp-presubmit/v1');
    expect(EXIT_CODES).toEqual({ PASSED: 0, ADVISORY: 0, BLOCKED: 1, 'NOT CHECKED': 2 });
  });
});

describe('runWpPresubmit input handling', () => {
  test.each([undefined, null, 42, '', '   '])('reports no-target for %p', (target) => {
    const res = runWpPresubmit(target);
    expect(res.verdict).toBe('NOT CHECKED');
    expect(res.reason).toBe('no-target');
    expect(res.target).toBe('');
    expect(res.notChecked).toEqual([{ path: '.', reason: 'no-target' }]);
    expect(calls).toHaveLength(0);
  });

  test('returns the full NOT CHECKED shape for a missing path', () => {
    const target = path.join(tmp, 'missing');
    expect(runWpPresubmit(target)).toEqual({
      schema: PRESUBMIT_SCHEMA,
      verdict: 'NOT CHECKED',
      reason: 'target-unreadable',
      target,
      headers: null,
      blocking: [],
      advisory: [],
      notChecked: [{ path: target, reason: 'target-unreadable' }],
      summary: { phpFiles: 0, blocking: 0, advisory: 0, notChecked: 1 },
    });
    expect(calls).toHaveLength(0);
  });

  test('rejects a file that is not a zip', () => {
    const res = runWpPresubmit(path.join(pluginDir, 'plugin.php'));
    expect(res.reason).toBe('unsupported-file-type');
    expect(calls).toHaveLength(0);
  });

  test.skipIf(isWindows)('rejects a symlinked target', () => {
    const link = path.join(tmp, 'link');
    fs.symlinkSync(pluginDir, link);
    expect(runWpPresubmit(link).reason).toBe('target-symlink-rejected');
    expect(calls).toHaveLength(0);
  });

  test.skipIf(isWindows)('rejects a target that is neither file nor directory', () => {
    expect(runWpPresubmit('/dev/null').reason).toBe('target-not-directory-or-zip');
    expect(calls).toHaveLength(0);
  });
});

describe('runWpPresubmit result mapping', () => {
  test('passes the directory, previousDir and ledger to the certifier', () => {
    const ledger = { entries: [] };
    runWpPresubmit(pluginDir, { previousDir: '/previous', ledger });
    expect(calls).toHaveLength(1);
    expect(calls[0].dir).toBe(pluginDir);
    expect(calls[0].opts.previousDir).toBe('/previous');
    expect(calls[0].opts.ledger).toBe(ledger);
  });

  test('maps findings to the public fields only', () => {
    certify = () => ({
      verdict: 'BLOCKED',
      headers: { name: 'My Plugin' },
      blockingFindings: [finding('B1')],
      advisoryFindings: [finding('A1')],
      summary: { phpFiles: 1, blocking: 1, advisory: 1, notChecked: 0 },
      inventoryDigest: 'abc123',
    });
    const res = runWpPresubmit(pluginDir);
    expect(res.verdict).toBe('BLOCKED');
    expect(res.reason).toBeNull();
    expect(res.headers).toEqual({ name: 'My Plugin' });
    expect(res.blocking).toEqual([{ ruleId: 'B1', file: 'plugin.php', line: 7, message: 'B1 message', remediation: 'fix it' }]);
    expect(res.advisory).toEqual([{ ruleId: 'A1', file: 'plugin.php', line: 7, message: 'A1 message', remediation: 'fix it' }]);
    expect(res.inventoryDigest).toBe('abc123');
    expect(res.summary.blocking).toBe(1);
  });

  test('defaults the optional certifier fields', () => {
    const res = runWpPresubmit(pluginDir);
    expect(res.headers).toBeNull();
    expect(res.blocking).toEqual([]);
    expect(res.advisory).toEqual([]);
    expect(res.notChecked).toEqual([]);
    expect(res.inventoryDigest).toBeNull();
  });

  test('gives a NOT CHECKED certificate a reason', () => {
    certify = () => ({ verdict: 'NOT CHECKED' });
    expect(runWpPresubmit(pluginDir).reason).toBe('nothing-checked');
    certify = () => ({ verdict: 'NOT CHECKED', reason: 'no-php' });
    expect(runWpPresubmit(pluginDir).reason).toBe('no-php');
  });

  test('turns a certifier exception into NOT CHECKED', () => {
    certify = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
    expect(runWpPresubmit(pluginDir).reason).toBe('certifier-failed:EACCES');
    certify = () => { throw new Error('boom'); };
    const res = runWpPresubmit(pluginDir);
    expect(res.verdict).toBe('NOT CHECKED');
    expect(res.reason).toBe('certifier-failed:error');
  });
});

describe.skipIf(!hasUnzip)('runWpPresubmit with zip input', () => {
  test('descends into the single plugin folder, ignores __MACOSX and cleans up', () => {
    const zip = path.join(tmp, 'plugin.ZIP');
    writeZip(zip, { 'my-plugin/plugin.php': '<?php', '__MACOSX/junk': 'x' });
    const res = runWpPresubmit(zip);
    expect(res.verdict).toBe('PASSED');
    expect(res.target).toBe(zip);
    expect(path.basename(calls[0].dir)).toBe('my-plugin');
    expect(calls[0].entries).toEqual(['plugin.php']);
    expect(fs.existsSync(calls[0].dir)).toBe(false);
    expect(fs.existsSync(path.dirname(calls[0].dir))).toBe(false);
  });

  test('uses the extraction root when the zip has several top-level entries', () => {
    const zip = path.join(tmp, 'flat.zip');
    writeZip(zip, { 'plugin.php': '<?php', 'readme.txt': 'readme' });
    runWpPresubmit(zip);
    expect(calls[0].entries).toEqual(['plugin.php', 'readme.txt']);
  });

  test('uses the extraction root when the only entry is a file', () => {
    const zip = path.join(tmp, 'single.zip');
    writeZip(zip, { 'plugin.php': '<?php' });
    runWpPresubmit(zip);
    expect(calls[0].entries).toEqual(['plugin.php']);
  });

  test('removes the extraction directory when the certifier throws', () => {
    const zip = path.join(tmp, 'plugin.zip');
    writeZip(zip, { 'my-plugin/plugin.php': '<?php' });
    certify = () => { throw new Error('boom'); };
    expect(runWpPresubmit(zip).reason).toBe('certifier-failed:error');
    expect(fs.existsSync(calls[0].dir)).toBe(false);
  });

  test('reports a corrupt zip as unreadable', () => {
    const zip = path.join(tmp, 'broken.zip');
    fs.writeFileSync(zip, 'this is not a zip archive');
    expect(runWpPresubmit(zip).reason).toBe('zip-unreadable');
    expect(calls).toHaveLength(0);
  });
});

describe('main', () => {
  let out;
  let err;
  let outSpy;
  let errSpy;

  beforeEach(() => {
    out = '';
    err = '';
    outSpy = spyOn(process.stdout, 'write').mockImplementation((chunk) => { out += chunk; return true; });
    errSpy = spyOn(process.stderr, 'write').mockImplementation((chunk) => { err += chunk; return true; });
  });

  afterEach(() => {
    outSpy.mockRestore();
    errSpy.mockRestore();
  });

  test.each(['--help', '-h'])('prints usage for %s and exits 0', (flag) => {
    expect(main([flag])).toBe(0);
    expect(out).toContain('Usage: gatetest wp-presubmit');
    expect(calls).toHaveLength(0);
  });

  test('exits 2 with usage when there is no target', () => {
    expect(main([])).toBe(2);
    expect(main(undefined)).toBe(2);
    expect(err).toContain('Usage:');
  });

  test('rejects --prev without a value', () => {
    expect(main([pluginDir, '--prev'])).toBe(2);
    expect(err).toContain('--prev needs a value');
    expect(calls).toHaveLength(0);
  });

  test('rejects unknown flags and extra targets', () => {
    expect(main(['--nope', pluginDir])).toBe(2);
    expect(main([pluginDir, 'second'])).toBe(2);
    expect(err).toContain('--nope');
    expect(err).toContain('second');
    expect(calls).toHaveLength(0);
  });

  test('forwards --prev to the certifier', () => {
    expect(main(['--prev', '/previous', pluginDir])).toBe(0);
    expect(calls[0].opts.previousDir).toBe('/previous');
  });

  test('prints JSON with --json', () => {
    expect(main([pluginDir, '--json'])).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.schema).toBe(PRESUBMIT_SCHEMA);
    expect(parsed.verdict).toBe('PASSED');
    expect(parsed.target).toBe(pluginDir);
  });

  test('renders findings and unchecked paths as text and exits 1 when BLOCKED', () => {
    certify = () => ({
      verdict: 'BLOCKED',
      blockingFindings: [finding('B1')],
      advisoryFindings: [finding('A1')],
      notChecked: [{ path: 'big.php', reason: 'too-large' }],
    });
    expect(main([pluginDir])).toBe(1);
    expect(out).toContain('WordPress.org pre-submit: BLOCKED');
    expect(out).toContain('  BLOCKED B1 plugin.php:7 B1 message');
    expect(out).toContain('  ADVISORY A1 plugin.php:7 A1 message');
    expect(out).toContain('  NOT CHECKED big.php: too-large');
  });

  test('exits 0 for ADVISORY', () => {
    certify = () => ({ verdict: 'ADVISORY', advisoryFindings: [finding('A1')] });
    expect(main([pluginDir])).toBe(0);
  });

  test('exits 2 and shows the reason when NOT CHECKED', () => {
    expect(main([path.join(tmp, 'missing')])).toBe(2);
    expect(out).toContain('NOT CHECKED (target-unreadable)');
  });
});
