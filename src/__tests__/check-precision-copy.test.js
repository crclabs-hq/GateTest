'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { afterEach, describe, expect, spyOn, test } = require('bun:test');

const { parseArgs, formatText, main } = require('../../scripts/ops/check-precision-copy');
const { scanPrecisionCopy } = require('../../src/core/precision-copy-guard');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'ops', 'check-precision-copy.js');
const USAGE_LINE = 'Usage: node scripts/ops/check-precision-copy.js [--root <dir>] [--json]';

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-precision-copy-'));
  tempDirs.push(dir);
  return dir;
}

function runMainCaptured(argv) {
  let stdout = '';
  let stderr = '';
  const stdoutSpy = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  const stderrSpy = spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  try {
    const exitCode = main(argv);
    return { exitCode, stdout, stderr };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('parseArgs', () => {
  test('defaults to repository root and text output when argv is empty', () => {
    expect(parseArgs([])).toEqual({
      ok: true,
      root: REPO_ROOT,
      json: false,
    });
  });

  test('parses --json flag', () => {
    expect(parseArgs(['--json'])).toEqual({
      ok: true,
      root: REPO_ROOT,
      json: true,
    });
  });

  test('parses --root followed by a directory argument', () => {
    expect(parseArgs(['--root', '/tmp/custom-root'])).toEqual({
      ok: true,
      root: '/tmp/custom-root',
      json: false,
    });
  });

  test('parses --root=<dir> inline argument', () => {
    expect(parseArgs(['--root=/tmp/inline-root'])).toEqual({
      ok: true,
      root: '/tmp/inline-root',
      json: false,
    });
  });

  test('parses --json and --root in either order', () => {
    expect(parseArgs(['--json', '--root', '/tmp/a'])).toEqual({
      ok: true,
      root: '/tmp/a',
      json: true,
    });
    expect(parseArgs(['--root=/tmp/b', '--json'])).toEqual({
      ok: true,
      root: '/tmp/b',
      json: true,
    });
  });

  test('uses the last --root value when specified multiple times', () => {
    expect(parseArgs(['--root', '/tmp/first', '--root=/tmp/second'])).toEqual({
      ok: true,
      root: '/tmp/second',
      json: false,
    });
  });

  test('accepts empty value in inline --root= syntax', () => {
    expect(parseArgs(['--root='])).toEqual({
      ok: true,
      root: '',
      json: false,
    });
  });

  test('rejects incomplete --root without a following value', () => {
    expect(parseArgs(['--root'])).toEqual({
      ok: false,
      error: 'Unknown or incomplete argument: --root',
    });
  });

  test('rejects --root followed by an empty string', () => {
    expect(parseArgs(['--root', ''])).toEqual({
      ok: false,
      error: 'Unknown or incomplete argument: --root',
    });
  });

  test('rejects unknown flags and unexpected positional arguments', () => {
    expect(parseArgs(['--verbose'])).toEqual({
      ok: false,
      error: 'Unknown or incomplete argument: --verbose',
    });
    expect(parseArgs(['some/path'])).toEqual({
      ok: false,
      error: 'Unknown or incomplete argument: some/path',
    });
    expect(parseArgs(['--json', '--unknown'])).toEqual({
      ok: false,
      error: 'Unknown or incomplete argument: --unknown',
    });
  });
});

describe('formatText', () => {
  test('formats a clean passing result with header and reason', () => {
    const output = formatText({
      status: 'PASSED',
      scannedFiles: 12,
      generatedImportFiles: 2,
      findings: [],
      unreadableFiles: [],
      reason: 'No hand-typed precision/recall figures detected.',
    });

    expect(output).toBe([
      '[precision-copy-guard] status=PASSED scannedFiles=12 generatedImportFiles=2 findings=0 unreadableFiles=0',
      'No hand-typed precision/recall figures detected.',
    ].join('\n'));
  });

  test('formats findings with file, line, ruleId, match, and excerpt', () => {
    const output = formatText({
      status: 'BLOCKED',
      scannedFiles: 8,
      generatedImportFiles: 1,
      findings: [
        {
          file: 'docs/README.md',
          line: 14,
          ruleId: 'GT-F.323',
          match: '99.4% precision',
          excerpt: 'Achieves 99.4% precision on benchmarks',
        },
        {
          file: 'site/index.html',
          line: 42,
          ruleId: 'GT-F.323',
          match: '0.2% FP',
          excerpt: 'Only 0.2% FP rate in CI',
        },
      ],
      unreadableFiles: [],
      reason: 'Detected 2 hand-typed metric claims.',
    });

    expect(output).toBe([
      '[precision-copy-guard] status=BLOCKED scannedFiles=8 generatedImportFiles=1 findings=2 unreadableFiles=0',
      'Detected 2 hand-typed metric claims.',
      '  docs/README.md:14 [GT-F.323] "99.4% precision" — Achieves 99.4% precision on benchmarks',
      '  site/index.html:42 [GT-F.323] "0.2% FP" — Only 0.2% FP rate in CI',
    ].join('\n'));
  });

  test('formats unreadable files before findings when both are present', () => {
    const output = formatText({
      status: 'NOT CHECKED',
      scannedFiles: 3,
      generatedImportFiles: 0,
      findings: [
        {
          file: 'docs/copy.md',
          line: 7,
          ruleId: 'GT-F.323',
          match: '98% recall',
          excerpt: 'Reports 98% recall',
        },
      ],
      unreadableFiles: [
        { path: 'docs/locked.md', error: 'EACCES: permission denied' },
      ],
      reason: 'Could not read all target files.',
    });

    expect(output).toBe([
      '[precision-copy-guard] status=NOT CHECKED scannedFiles=3 generatedImportFiles=0 findings=1 unreadableFiles=1',
      'Could not read all target files.',
      '  UNREADABLE docs/locked.md: EACCES: permission denied',
      '  docs/copy.md:7 [GT-F.323] "98% recall" — Reports 98% recall',
    ].join('\n'));
  });
});

describe('main', () => {
  test('returns exit code 2 and writes usage to stderr for invalid arguments', () => {
    const res = runMainCaptured(['--bogus']);

    expect(res.exitCode).toBe(2);
    expect(res.stdout).toBe('');
    expect(res.stderr).toBe(`Unknown or incomplete argument: --bogus\n${USAGE_LINE}\n`);
  });

  test('returns exit code 2 and writes usage to stderr for incomplete --root', () => {
    const res = runMainCaptured(['--root']);

    expect(res.exitCode).toBe(2);
    expect(res.stdout).toBe('');
    expect(res.stderr).toBe(`Unknown or incomplete argument: --root\n${USAGE_LINE}\n`);
  });

  test('prints formatted text output and returns scan exit code for --root <dir>', () => {
    const tmpDir = makeTempDir();
    const expected = scanPrecisionCopy(tmpDir);
    const res = runMainCaptured(['--root', tmpDir]);

    expect(res.exitCode).toBe(expected.exitCode);
    expect(res.stderr).toBe('');
    expect(res.stdout).toBe(`${formatText(expected)}\n`);
  });

  test('prints pretty-formatted JSON output and returns scan exit code for --json', () => {
    const tmpDir = makeTempDir();
    const expected = scanPrecisionCopy(tmpDir);
    const res = runMainCaptured([`--root=${tmpDir}`, '--json']);

    expect(res.exitCode).toBe(expected.exitCode);
    expect(res.stderr).toBe('');
    const parsed = JSON.parse(res.stdout);
    expect(res.stdout).toBe(`${JSON.stringify(parsed, null, 2)}\n`);
    expect(parsed.status).toBe(expected.status);
    expect(parsed.exitCode).toBe(expected.exitCode);
    expect(parsed.scannedFiles).toBe(expected.scannedFiles);
    expect(parsed.generatedImportFiles).toBe(expected.generatedImportFiles);
    expect(parsed.findings).toEqual(expected.findings);
    expect(parsed.unreadableFiles).toEqual(expected.unreadableFiles);
    expect(parsed.reason).toBe(expected.reason);
  });
});

describe('CLI entrypoint', () => {
  test('exits with code 2 and prints usage on invalid CLI flag', () => {
    const proc = spawnSync(process.execPath, [SCRIPT_PATH, '--not-a-flag'], {
      encoding: 'utf8',
    });

    expect(proc.error).toBeUndefined();
    expect(proc.status).toBe(2);
    expect(proc.stdout).toBe('');
    expect(proc.stderr).toBe(`Unknown or incomplete argument: --not-a-flag\n${USAGE_LINE}\n`);
  });

  test('runs end-to-end with --root and --json and matches scanPrecisionCopy', () => {
    const tmpDir = makeTempDir();
    const expected = scanPrecisionCopy(tmpDir);
    const proc = spawnSync(process.execPath, [SCRIPT_PATH, '--root', tmpDir, '--json'], {
      encoding: 'utf8',
    });

    expect(proc.error).toBeUndefined();
    expect(proc.status).toBe(expected.exitCode);
    expect(proc.stderr).toBe('');
    const parsed = JSON.parse(proc.stdout);
    expect(parsed.status).toBe(expected.status);
    expect(parsed.exitCode).toBe(expected.exitCode);
    expect(parsed.findings).toEqual(expected.findings);
    expect(parsed.unreadableFiles).toEqual(expected.unreadableFiles);
  });
});
