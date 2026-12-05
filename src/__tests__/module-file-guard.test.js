'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, test, expect, afterEach } = require('bun:test');

const {
  DEFAULT_MAX_MODULE_FILE_BYTES,
  resolveProjectRoot,
  ensureResult,
  safeReadTextFile,
  recordFileNotChecked,
} = require('../core/module-file-guard');
const { failureDetails } = require('../core/diagnostic');

const tempDirs = [];

function createTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'module-file-guard-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('module-file-guard', () => {
  test('exports expected default max file size constant (5 MiB)', () => {
    expect(DEFAULT_MAX_MODULE_FILE_BYTES).toBe(5 * 1024 * 1024);
  });

  describe('resolveProjectRoot', () => {
    test('returns config.projectRoot when it is a non-empty string', () => {
      expect(resolveProjectRoot({ projectRoot: '/tmp/my-project' })).toBe('/tmp/my-project');
    });

    test('falls back to process.cwd() for missing, empty, or non-string projectRoot', () => {
      const cwd = process.cwd();
      expect(resolveProjectRoot()).toBe(cwd);
      expect(resolveProjectRoot(null)).toBe(cwd);
      expect(resolveProjectRoot({})).toBe(cwd);
      expect(resolveProjectRoot({ projectRoot: '' })).toBe(cwd);
      expect(resolveProjectRoot({ projectRoot: 42 })).toBe(cwd);
      expect(resolveProjectRoot({ projectRoot: null })).toBe(cwd);
    });
  });

  describe('ensureResult', () => {
    test('returns the provided result object when it has an addCheck function', () => {
      const checks = [];
      const existing = {
        checks,
        addCheck(name, passed, details) {
          checks.push({ name, passed, details });
        },
      };
      expect(ensureResult(existing)).toBe(existing);
    });

    test('returns a safe no-op result object when input is null, undefined, or lacks addCheck', () => {
      for (const invalid of [undefined, null, {}, { addCheck: 'nope' }, 123]) {
        const safe = ensureResult(invalid);
        expect(Array.isArray(safe.checks)).toBe(true);
        expect(safe.checks).toEqual([]);
        expect(typeof safe.addCheck).toBe('function');
        expect(() => safe.addCheck('check:id', false, {})).not.toThrow();
      }
    });
  });

  describe('safeReadTextFile', () => {
    test('reads a regular UTF-8 text file within the default size limit', () => {
      const dir = createTempDir();
      const filePath = path.join(dir, 'sample.js');
      const content = 'const greeting = "héllo 🌍";\n';
      fs.writeFileSync(filePath, content, 'utf8');

      const res = safeReadTextFile(filePath);
      expect(res).toEqual({
        ok: true,
        content,
        size: Buffer.byteLength(content, 'utf8'),
      });
    });

    test('allows a file whose byte size equals maxBytes exactly', () => {
      const dir = createTempDir();
      const filePath = path.join(dir, 'exact.txt');
      const content = '1234567890';
      fs.writeFileSync(filePath, content, 'utf8');

      const res = safeReadTextFile(filePath, 10);
      expect(res).toEqual({ ok: true, content, size: 10 });
    });

    test('allows an empty file when maxBytes is 0', () => {
      const dir = createTempDir();
      const filePath = path.join(dir, 'empty.txt');
      fs.writeFileSync(filePath, '', 'utf8');

      const res = safeReadTextFile(filePath, 0);
      expect(res).toEqual({ ok: true, content: '', size: 0 });
    });

    test('rejects a file larger than maxBytes with reason oversize', () => {
      const dir = createTempDir();
      const filePath = path.join(dir, 'large.txt');
      const content = 'a'.repeat(65);
      fs.writeFileSync(filePath, content, 'utf8');

      const res = safeReadTextFile(filePath, 64);
      expect(res).toEqual({
        ok: false,
        reason: 'oversize',
        size: 65,
        maxBytes: 64,
      });
      expect('content' in res).toBe(false);
    });

    test('rejects a directory with reason read-error and Not a regular file', () => {
      const dir = createTempDir();
      const res = safeReadTextFile(dir);
      expect(res).toEqual({
        ok: false,
        reason: 'read-error',
        error: 'Not a regular file',
      });
    });

    test('returns read-error with message when the file does not exist', () => {
      const dir = createTempDir();
      const missingPath = path.join(dir, 'does-not-exist.js');

      const res = safeReadTextFile(missingPath);
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('read-error');
      expect(typeof res.error).toBe('string');
      expect(res.error.length).toBeGreaterThan(0);
    });

    test('returns read-error cleanly when given an invalid filePath value', () => {
      const res = safeReadTextFile(null);
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('read-error');
      expect(typeof res.error).toBe('string');
      expect(res.error.length).toBeGreaterThan(0);
    });
  });

  describe('recordFileNotChecked', () => {
    function createMockResult() {
      const calls = [];
      return {
        calls,
        addCheck(name, passed, details) {
          calls.push({ name, passed, details });
        },
      };
    }

    test('does nothing when result is missing or lacks addCheck', () => {
      expect(() =>
        recordFileNotChecked(null, 'bashSafety', 'a.sh', { reason: 'oversize', size: 10, maxBytes: 5 })
      ).not.toThrow();
      expect(() => recordFileNotChecked(undefined, 'bashSafety', 'a.sh', {})).not.toThrow();
      expect(() => recordFileNotChecked({}, 'bashSafety', 'a.sh', {})).not.toThrow();
    });

    test('records an oversize not-checked diagnostic with size and limit details', () => {
      const result = createMockResult();
      recordFileNotChecked(result, 'bashSafety', 'scripts/huge.sh', {
        reason: 'oversize',
        size: 6000000,
        maxBytes: 5242880,
      });

      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]).toEqual({
        name: 'bashSafety:not-checked:scripts/huge.sh',
        passed: false,
        details: failureDetails(
          'scripts/huge.sh not checked: file size (6000000 bytes) exceeds the 5242880-byte scan limit.',
          null,
          {
            severity: 'info',
            notChecked: true,
            file: 'scripts/huge.sh',
            reason: 'oversize',
          }
        ),
      });
    });

    test('records a read-error not-checked diagnostic with and without error payload', () => {
      const result = createMockResult();
      recordFileNotChecked(result, 'authBypass', 'src/locked.js', {
        reason: 'read-error',
        error: 'EACCES: permission denied',
      });
      recordFileNotChecked(result, 'authBypass', 'src/unknown.js', {
        reason: 'read-error',
      });

      expect(result.calls).toHaveLength(2);
      expect(result.calls[0]).toEqual({
        name: 'authBypass:not-checked:src/locked.js',
        passed: false,
        details: failureDetails(
          'src/locked.js not checked: file could not be read.',
          'EACCES: permission denied',
          {
            severity: 'info',
            notChecked: true,
            file: 'src/locked.js',
            reason: 'read-error',
          }
        ),
      });
      expect(result.calls[1]).toEqual({
        name: 'authBypass:not-checked:src/unknown.js',
        passed: false,
        details: failureDetails(
          'src/unknown.js not checked: file could not be read.',
          null,
          {
            severity: 'info',
            notChecked: true,
            file: 'src/unknown.js',
            reason: 'read-error',
          }
        ),
      });
    });

    test('records unexpected scan errors and defaults reason to scan-error when omitted', () => {
      const result = createMockResult();
      const boom = new RangeError('Maximum call stack size exceeded');

      recordFileNotChecked(result, 'nPlusOne', 'src/deep.js', boom);
      recordFileNotChecked(result, 'nPlusOne', 'src/custom.js', {
        reason: 'recursion-limit',
        error: 'depth > 100',
      });

      expect(result.calls).toHaveLength(2);
      expect(result.calls[0]).toEqual({
        name: 'nPlusOne:not-checked:src/deep.js',
        passed: false,
        details: failureDetails(
          'src/deep.js not checked: analysis failed unexpectedly.',
          boom,
          {
            severity: 'info',
            notChecked: true,
            file: 'src/deep.js',
            reason: 'scan-error',
          }
        ),
      });
      expect(result.calls[1]).toEqual({
        name: 'nPlusOne:not-checked:src/custom.js',
        passed: false,
        details: failureDetails(
          'src/custom.js not checked: analysis failed unexpectedly.',
          'depth > 100',
          {
            severity: 'info',
            notChecked: true,
            file: 'src/custom.js',
            reason: 'recursion-limit',
          }
        ),
      });
    });
  });
});
