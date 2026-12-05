'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, test, expect, beforeEach, afterEach } = require('bun:test');

const {
  DEFAULT_MAX_MODULE_FILE_BYTES,
  resolveProjectRoot,
  ensureResult,
  safeReadTextFile,
  recordFileNotChecked,
} = require('../core/module-file-guard');
const { failureDetails } = require('../core/diagnostic');

describe('module-file-guard', () => {
  describe('DEFAULT_MAX_MODULE_FILE_BYTES', () => {
    test('defaults to 5 MiB', () => {
      expect(DEFAULT_MAX_MODULE_FILE_BYTES).toBe(5 * 1024 * 1024);
    });
  });

  describe('resolveProjectRoot', () => {
    test('returns config.projectRoot when it is a non-empty string', () => {
      expect(resolveProjectRoot({ projectRoot: '/tmp/my-project' })).toBe('/tmp/my-project');
    });

    test('falls back to process.cwd() when config is missing or projectRoot is invalid', () => {
      const cwd = process.cwd();
      expect(resolveProjectRoot()).toBe(cwd);
      expect(resolveProjectRoot(null)).toBe(cwd);
      expect(resolveProjectRoot({})).toBe(cwd);
      expect(resolveProjectRoot({ projectRoot: '' })).toBe(cwd);
      expect(resolveProjectRoot({ projectRoot: 42 })).toBe(cwd);
      expect(resolveProjectRoot({ projectRoot: true })).toBe(cwd);
      expect(resolveProjectRoot({ projectRoot: {} })).toBe(cwd);
    });
  });

  describe('ensureResult', () => {
    test('returns the provided result object when addCheck is a function', () => {
      const calls = [];
      const result = {
        checks: [],
        addCheck(name, passed, details) {
          calls.push({ name, passed, details });
        },
      };

      const ensured = ensureResult(result);
      expect(ensured).toBe(result);
      ensured.addCheck('sample', true, null);
      expect(calls).toHaveLength(1);
    });

    test('returns a safe no-op result fallback for invalid inputs', () => {
      for (const invalid of [undefined, null, {}, { addCheck: 'nope' }, 123, 'str']) {
        const fallback = ensureResult(invalid);
        expect(Array.isArray(fallback.checks)).toBe(true);
        expect(fallback.checks).toEqual([]);
        expect(typeof fallback.addCheck).toBe('function');
        expect(() => fallback.addCheck('check', false, { msg: 'err' })).not.toThrow();
      }
    });

    test('returns distinct fallback objects across calls', () => {
      const first = ensureResult(null);
      const second = ensureResult(null);
      expect(first).not.toBe(second);
      expect(first.checks).not.toBe(second.checks);
    });
  });

  describe('safeReadTextFile', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'module-file-guard-test-'));
    });

    afterEach(() => {
      if (tmpDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        tmpDir = null;
      }
    });

    test('reads a regular UTF-8 file within the byte limit and reports byte size', () => {
      const filePath = path.join(tmpDir, 'sample.js');
      const content = 'const greeting = "héllo 🚀";\n';
      fs.writeFileSync(filePath, content, 'utf8');
      const expectedBytes = Buffer.byteLength(content, 'utf8');

      const res = safeReadTextFile(filePath);
      expect(res).toEqual({
        ok: true,
        content,
        size: expectedBytes,
      });
    });

    test('allows a file whose byte size equals maxBytes exactly', () => {
      const filePath = path.join(tmpDir, 'exact.txt');
      const content = '0123456789';
      fs.writeFileSync(filePath, content, 'utf8');

      const res = safeReadTextFile(filePath, 10);
      expect(res).toEqual({
        ok: true,
        content,
        size: 10,
      });
    });

    test('allows an empty file when maxBytes is 0', () => {
      const filePath = path.join(tmpDir, 'empty.txt');
      fs.writeFileSync(filePath, '', 'utf8');

      const res = safeReadTextFile(filePath, 0);
      expect(res).toEqual({
        ok: true,
        content: '',
        size: 0,
      });
    });

    test('rejects a file exceeding maxBytes with oversize metadata', () => {
      const filePath = path.join(tmpDir, 'large.txt');
      const content = 'a'.repeat(11);
      fs.writeFileSync(filePath, content, 'utf8');

      const res = safeReadTextFile(filePath, 10);
      expect(res).toEqual({
        ok: false,
        reason: 'oversize',
        size: 11,
        maxBytes: 10,
      });
    });

    test('rejects directories as non-regular files', () => {
      const dirPath = path.join(tmpDir, 'subdir');
      fs.mkdirSync(dirPath);

      const res = safeReadTextFile(dirPath);
      expect(res).toEqual({
        ok: false,
        reason: 'read-error',
        error: 'Not a regular file',
      });
    });

    test('returns read-error when the file does not exist', () => {
      const missingPath = path.join(tmpDir, 'does-not-exist.js');
      const res = safeReadTextFile(missingPath);

      expect(res.ok).toBe(false);
      expect(res.reason).toBe('read-error');
      expect(typeof res.error).toBe('string');
      expect(res.error.length).toBeGreaterThan(0);
    });

    test('returns read-error instead of throwing on invalid filePath types', () => {
      const res = safeReadTextFile(null);
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('read-error');
      expect(typeof res.error).toBe('string');
      expect(res.error.length).toBeGreaterThan(0);
    });
  });

  describe('recordFileNotChecked', () => {
    function createRecorder() {
      const checks = [];
      return {
        checks,
        addCheck(name, passed, details) {
          checks.push({ name, passed, details });
        },
      };
    }

    test('no-ops safely when result is missing or lacks addCheck', () => {
      expect(() => recordFileNotChecked(null, 'a11y', 'src/app.jsx', { reason: 'oversize' })).not.toThrow();
      expect(() => recordFileNotChecked(undefined, 'a11y', 'src/app.jsx', {})).not.toThrow();
      expect(() => recordFileNotChecked({}, 'a11y', 'src/app.jsx', {})).not.toThrow();
      expect(() => recordFileNotChecked({ addCheck: 123 }, 'a11y', 'src/app.jsx', {})).not.toThrow();
    });

    test('records an oversize NOT CHECKED diagnostic with exact limit details', () => {
      const recorder = createRecorder();
      recordFileNotChecked(recorder, 'a11y', 'src/huge.jsx', {
        reason: 'oversize',
        size: 6000000,
        maxBytes: 5242880,
      });

      expect(recorder.checks).toHaveLength(1);
      expect(recorder.checks[0]).toEqual({
        name: 'a11y:not-checked:src/huge.jsx',
        passed: false,
        details: failureDetails(
          'src/huge.jsx not checked: file size (6000000 bytes) exceeds the 5242880-byte scan limit.',
          null,
          {
            severity: 'info',
            notChecked: true,
            file: 'src/huge.jsx',
            reason: 'oversize',
          }
        ),
      });
    });

    test('records a read-error NOT CHECKED diagnostic with error message', () => {
      const recorder = createRecorder();
      recordFileNotChecked(recorder, 'error-swallow', 'src/unreadable.js', {
        reason: 'read-error',
        error: 'EACCES: permission denied',
      });

      expect(recorder.checks).toHaveLength(1);
      expect(recorder.checks[0]).toEqual({
        name: 'error-swallow:not-checked:src/unreadable.js',
        passed: false,
        details: failureDetails(
          'src/unreadable.js not checked: file could not be read.',
          'EACCES: permission denied',
          {
            severity: 'info',
            notChecked: true,
            file: 'src/unreadable.js',
            reason: 'read-error',
          }
        ),
      });
    });

    test('normalizes missing or empty read-error detail.error to null', () => {
      const recorder = createRecorder();
      recordFileNotChecked(recorder, 'a11y', 'src/empty-err.js', {
        reason: 'read-error',
        error: '',
      });

      expect(recorder.checks).toHaveLength(1);
      expect(recorder.checks[0].details).toEqual(
        failureDetails(
          'src/empty-err.js not checked: file could not be read.',
          null,
          {
            severity: 'info',
            notChecked: true,
            file: 'src/empty-err.js',
            reason: 'read-error',
          }
        )
      );
    });

    test('defaults reason to scan-error when detail is an Error instance', () => {
      const recorder = createRecorder();
      const boom = new Error('AST parse exploded');
      recordFileNotChecked(recorder, 'error-swallow', 'src/broken.js', boom);

      expect(recorder.checks).toHaveLength(1);
      expect(recorder.checks[0]).toEqual({
        name: 'error-swallow:not-checked:src/broken.js',
        passed: false,
        details: failureDetails(
          'src/broken.js not checked: analysis failed unexpectedly.',
          boom,
          {
            severity: 'info',
            notChecked: true,
            file: 'src/broken.js',
            reason: 'scan-error',
          }
        ),
      });
    });

    test('handles custom reason and explicit detail.error (including null)', () => {
      const recorder = createRecorder();
      recordFileNotChecked(recorder, 'a11y', 'src/weird.tsx', {
        reason: 'parse-error',
        error: 'Unexpected token',
      });
      recordFileNotChecked(recorder, 'a11y', 'src/null-err.tsx', {
        reason: 'scan-error',
        error: null,
      });

      expect(recorder.checks).toHaveLength(2);
      expect(recorder.checks[0].details).toEqual(
        failureDetails(
          'src/weird.tsx not checked: analysis failed unexpectedly.',
          'Unexpected token',
          {
            severity: 'info',
            notChecked: true,
            file: 'src/weird.tsx',
            reason: 'parse-error',
          }
        )
      );
      expect(recorder.checks[1].details).toEqual(
        failureDetails(
          'src/null-err.tsx not checked: analysis failed unexpectedly.',
          null,
          {
            severity: 'info',
            notChecked: true,
            file: 'src/null-err.tsx',
            reason: 'scan-error',
          }
        )
      );
    });

    test('integrates directly with failed safeReadTextFile results', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'module-file-guard-int-'));
      try {
        const bigFile = path.join(tmpDir, 'big.js');
        fs.writeFileSync(bigFile, 'x'.repeat(32), 'utf8');

        const readResult = safeReadTextFile(bigFile, 16);
        expect(readResult.ok).toBe(false);

        const recorder = createRecorder();
        recordFileNotChecked(recorder, 'a11y', 'big.js', readResult);

        expect(recorder.checks).toHaveLength(1);
        expect(recorder.checks[0]).toEqual({
          name: 'a11y:not-checked:big.js',
          passed: false,
          details: failureDetails(
            'big.js not checked: file size (32 bytes) exceeds the 16-byte scan limit.',
            null,
            {
              severity: 'info',
              notChecked: true,
              file: 'big.js',
              reason: 'oversize',
            }
          ),
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
