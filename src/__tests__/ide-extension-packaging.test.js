'use strict';

const { describe, test, expect, beforeEach, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  ALL_TARGETS,
  PNG_MAGIC,
  hasPngMagic,
  parsePngDimensions,
  auditIdeExtensionManifest,
  auditRepoIdeExtension,
} = require('../core/ide-extension-packaging');

function makePng(width = 128, height = 128) {
  const buf = Buffer.alloc(24);
  PNG_MAGIC.copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeManifest(overrides = {}) {
  return {
    name: 'my-extension',
    displayName: 'My Extension',
    publisher: 'acme',
    version: '1.2.3',
    engines: { vscode: '^1.90.0' },
    activationEvents: [],
    contributes: { commands: [{ command: 'acme.run', title: 'Run' }] },
    license: 'SEE LICENSE IN LICENSE.txt',
    icon: 'media/icon.png',
    main: 'out/extension.js',
    ...overrides,
  };
}

function makeFiles(overrides = {}) {
  return {
    'LICENSE.txt': Buffer.from('Proprietary. All rights reserved.'),
    'media/icon.png': makePng(),
    'out/extension.js': Buffer.from('module.exports = {};'),
    'README.md': Buffer.from('# My Extension'),
    ...overrides,
  };
}

function memoryIo(files) {
  const has = (rel) => Object.prototype.hasOwnProperty.call(files, rel) && files[rel] !== undefined;
  return {
    fileExists: has,
    readFileBytes: (rel) => (has(rel) ? files[rel] : null),
  };
}

const audit = (manifest = {}, files = {}) =>
  auditIdeExtensionManifest(makeManifest(manifest), memoryIo(makeFiles(files)));

const codes = (result) => result.violations.map((v) => v.code);

describe('hasPngMagic', () => {
  test('accepts a Buffer or Uint8Array starting with the PNG signature', () => {
    expect(hasPngMagic(makePng())).toBe(true);
    expect(hasPngMagic(new Uint8Array(makePng()))).toBe(true);
  });

  test('rejects missing, short, and non-PNG input', () => {
    expect(hasPngMagic(null)).toBe(false);
    expect(hasPngMagic(PNG_MAGIC.subarray(0, 7))).toBe(false);
    expect(hasPngMagic(Buffer.from('<svg></svg>'))).toBe(false);
  });
});

describe('parsePngDimensions', () => {
  test('reads width and height from the IHDR chunk', () => {
    expect(parsePngDimensions(makePng(256, 512))).toEqual({ width: 256, height: 512 });
  });

  test('returns null for a truncated header', () => {
    expect(parsePngDimensions(makePng().subarray(0, 23))).toBeNull();
  });

  test('returns null when the first chunk is not IHDR', () => {
    const png = makePng();
    png.write('IDAT', 12, 'ascii');
    expect(parsePngDimensions(png)).toBeNull();
  });
});

describe('auditIdeExtensionManifest status', () => {
  test('passes a complete manifest for every target', () => {
    const result = audit();
    expect(result.violations).toEqual([]);
    expect(result.status).toBe('PASSED');
    expect(result.targets).toEqual({ vscode: 'PASSED', cursor: 'PASSED', windsurf: 'PASSED' });
    expect(result.checkedAssets.icon).toMatchObject({ status: 'PASSED', validPng: true, width: 128, height: 128 });
    expect(result.checkedAssets.license.status).toBe('PASSED');
    expect(result.checkedAssets.main.status).toBe('PASSED');
    expect(result.checkedAssets.readme.status).toBe('PASSED');
  });

  test.each([[null], [undefined], [[]], ['package.json']])('reports NOT CHECKED for non-object manifest %p', (input) => {
    const result = auditIdeExtensionManifest(input);
    expect(result.status).toBe('NOT CHECKED');
    expect(result.violations).toEqual([]);
    for (const target of ALL_TARGETS) expect(result.targets[target]).toBe('NOT CHECKED');
  });

  test('does not claim PASSED when no file access is available', () => {
    const result = auditIdeExtensionManifest(makeManifest());
    expect(result.violations).toEqual([]);
    expect(result.status).toBe('NOT CHECKED');
    expect(result.targets.vscode).toBe('NOT CHECKED');
  });

  test('stays NOT CHECKED when files can be located but not read', () => {
    const { fileExists } = memoryIo(makeFiles());
    const result = auditIdeExtensionManifest(makeManifest(), { fileExists });
    expect(result.status).toBe('NOT CHECKED');
    expect(result.checkedAssets.icon.status).toBe('NOT CHECKED');
    expect(result.checkedAssets.license.status).toBe('NOT CHECKED');
  });
});

describe('manifest field rules', () => {
  test.each([
    [{ name: 'Bad Name' }, 'invalid-name'],
    [{ displayName: '  ' }, 'missing-field'],
    [{ publisher: 'bad publisher' }, 'invalid-publisher'],
    [{ version: '1.2' }, 'invalid-version'],
    [{ enabledApiProposals: ['chatProvider'] }, 'proposed-api-disallowed'],
    [{ activationEvents: undefined }, 'invalid-activation-events'],
    [{ activationEvents: [''] }, 'invalid-activation-events'],
    [{ activationEvents: ['*'] }, 'wildcard-activation-event'],
    [{ contributes: {} }, 'invalid-contributes'],
    [{ contributes: { commands: [{ command: 'acme.run' }] } }, 'invalid-contributes-commands'],
    [{ contributes: { configuration: {} } }, 'empty-activation-events'],
  ])('blocks %p with %s', (overrides, code) => {
    const result = audit(overrides);
    expect(codes(result)).toContain(code);
    expect(result.status).toBe('BLOCKED');
  });
});

describe('engines.vscode', () => {
  test('accepts the Open VSX baseline minor', () => {
    expect(audit({ engines: { vscode: '^1.105.0' } }).status).toBe('PASSED');
  });

  test('blocks only Cursor and Windsurf above the baseline', () => {
    const result = audit({ engines: { vscode: '^1.106.0' } });
    expect(codes(result)).toEqual(['open-vsx-engine-too-new']);
    expect(result.targets).toEqual({ vscode: 'PASSED', cursor: 'BLOCKED', windsurf: 'BLOCKED' });
    expect(result.status).toBe('BLOCKED');
  });

  test.each([
    ['*', 'invalid-engines-vscode'],
    ['latest', 'invalid-engines-vscode'],
    ['1.x', 'invalid-engines-vscode'],
    ['<1.100.0', 'invalid-engines-vscode'],
    ['^2.0.0', 'unsupported-engines-major'],
  ])('rejects range %s', (range, code) => {
    expect(codes(audit({ engines: { vscode: range } }))).toEqual([code]);
  });

  test('requires the field', () => {
    const result = audit({ engines: {} });
    expect(result.violations[0]).toMatchObject({ code: 'missing-field', field: 'engines.vscode' });
  });
});

describe('license', () => {
  test.each([['UNLICENSED'], ['Proprietary']])('accepts %s without a license file', (license) => {
    const result = audit({ license });
    expect(result.status).toBe('PASSED');
    expect(result.checkedAssets.license).toBeUndefined();
  });

  test.each([['MIT'], ['Apache-2.0'], ['Commercial']])('rejects %s', (license) => {
    expect(codes(audit({ license }))).toEqual(['license-not-proprietary']);
  });

  test.each([
    [undefined, 'license-file-missing'],
    [Buffer.alloc(0), 'license-file-empty'],
    [Buffer.from('MIT License'), 'license-file-oss-mismatch'],
  ])('checks the referenced file contents (%#)', (contents, code) => {
    const result = audit({}, { 'LICENSE.txt': contents });
    expect(codes(result)).toEqual([code]);
    expect(result.checkedAssets.license.status).toBe('BLOCKED');
  });

  test('rejects a license path that escapes the extension directory', () => {
    expect(codes(audit({ license: 'SEE LICENSE IN ../LICENSE' }))).toEqual(['unsafe-asset-path']);
  });
});

describe('icon', () => {
  test.each([
    ['../icon.png', 'unsafe-asset-path'],
    ['/tmp/icon.png', 'unsafe-asset-path'],
    ['C:/icon.png', 'unsafe-asset-path'],
    ['media/icon.svg', 'icon-svg-rejected'],
    ['media/icon.jpg', 'icon-invalid-format'],
    ['media/other.png', 'icon-missing'],
  ])('rejects path %s', (icon, code) => {
    const result = audit({ icon });
    expect(codes(result)).toEqual([code]);
    expect(result.checkedAssets.icon.status).toBe('BLOCKED');
  });

  test.each([
    ['empty', Buffer.alloc(0), 'icon-empty'],
    ['not a PNG', Buffer.from('plain text file'), 'icon-invalid-png-magic'],
    ['zero-sized', makePng(0, 0), 'icon-corrupt-ihdr'],
    ['127px', makePng(127, 127), 'icon-too-small'],
    ['non-square', makePng(256, 128), 'icon-not-square'],
  ])('rejects a %s icon', (_label, bytes, code) => {
    const result = audit({}, { 'media/icon.png': bytes });
    expect(codes(result)).toEqual([code]);
    expect(result.checkedAssets.icon.validPng).toBe(false);
  });
});

describe('main entrypoint and README', () => {
  test('hints at compiling when a build script exists and main is missing', () => {
    const result = audit({ scripts: { compile: 'tsc' } }, { 'out/extension.js': undefined });
    expect(codes(result)).toEqual(['main-entrypoint-missing']);
    expect(result.violations[0].message).toContain('compile extension before packaging');
  });

  test('blocks an empty main entrypoint', () => {
    expect(codes(audit({}, { 'out/extension.js': Buffer.alloc(0) }))).toEqual(['main-entrypoint-empty']);
  });

  test('accepts a lowercase readme.md', () => {
    const result = audit({}, { 'README.md': undefined, 'readme.md': Buffer.from('# Docs') });
    expect(result.status).toBe('PASSED');
    expect(result.checkedAssets.readme.path).toBe('readme.md');
  });

  test('blocks a missing or empty README', () => {
    expect(codes(audit({}, { 'README.md': undefined }))).toEqual(['readme-missing']);
    expect(codes(audit({}, { 'README.md': Buffer.alloc(0) }))).toEqual(['readme-empty']);
  });
});

describe('auditRepoIdeExtension', () => {
  let tmp;
  let dir;

  const write = (rel, contents) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  };

  const writeExtension = () => {
    write('package.json', JSON.stringify(makeManifest()));
    for (const [rel, contents] of Object.entries(makeFiles())) write(rel, contents);
  };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-ext-'));
    dir = path.join(tmp, 'extension');
    fs.mkdirSync(dir);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('passes a complete extension on disk', () => {
    writeExtension();
    const result = auditRepoIdeExtension(dir);
    expect(result.violations).toEqual([]);
    expect(result.status).toBe('PASSED');
  });

  test('blocks an icon symlinked from outside the extension directory', () => {
    writeExtension();
    const outside = path.join(tmp, 'outside.png');
    fs.writeFileSync(outside, makePng());
    fs.rmSync(path.join(dir, 'media/icon.png'));
    fs.symlinkSync(outside, path.join(dir, 'media/icon.png'));
    expect(codes(auditRepoIdeExtension(dir))).toEqual(['icon-missing']);
  });

  test('reports NOT CHECKED when the directory cannot be audited', () => {
    expect(auditRepoIdeExtension('').status).toBe('NOT CHECKED');
    expect(auditRepoIdeExtension(path.join(tmp, 'nope')).reason).toContain('ENOENT');
    expect(auditRepoIdeExtension(dir).reason).toContain('package.json not readable');
    write('file.txt', 'x');
    expect(auditRepoIdeExtension(path.join(dir, 'file.txt')).reason).toContain('not a directory');
  });

  test.each([
    ['{ not json', 'invalid JSON'],
    ['[]', 'must be a JSON object'],
  ])('reports NOT CHECKED for package.json %s', (contents, reason) => {
    write('package.json', contents);
    const result = auditRepoIdeExtension(dir);
    expect(result.status).toBe('NOT CHECKED');
    expect(result.reason).toContain(reason);
  });
});
