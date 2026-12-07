'use strict';

const { describe, test, expect } = require('bun:test');
const {
  KNOWN_FLAGS,
  USAGE_EXIT_CODE,
  parseArgs,
  hasArgProblems,
  argProblemsAreFatal,
  describeArgProblems,
  projectPathProblem,
} = require('../core/cli-args');

describe('cli-args: --ai-referee and --no-ai-referee (GT-F.329)', () => {
  test('registers both referee flags in KNOWN_FLAGS', () => {
    expect(KNOWN_FLAGS).toContain('--ai-referee');
    expect(KNOWN_FLAGS).toContain('--no-ai-referee');
  });

  test('leaves aiReferee and noAiReferee undefined by default', () => {
    const args = parseArgs([]);
    expect(args.aiReferee).toBeUndefined();
    expect(args.noAiReferee).toBeUndefined();
    expect(hasArgProblems(args)).toBe(false);
  });

  test('enables aiReferee when --ai-referee is passed alone', () => {
    const args = parseArgs(['--ai-referee']);
    expect(args.aiReferee).toBe(true);
    expect(args.noAiReferee).toBeUndefined();
    expect(hasArgProblems(args)).toBe(false);
  });

  test('disables aiReferee when --no-ai-referee is passed alone', () => {
    const args = parseArgs(['--no-ai-referee']);
    expect(args.noAiReferee).toBe(true);
    expect(args.aiReferee).toBe(false);
    expect(hasArgProblems(args)).toBe(false);
  });

  test('fails closed when --ai-referee is followed by --no-ai-referee', () => {
    const args = parseArgs(['--ai-referee', '--no-ai-referee']);
    expect(args.noAiReferee).toBe(true);
    expect(args.aiReferee).toBe(false);
    expect(hasArgProblems(args)).toBe(false);
  });

  test('fails closed when --no-ai-referee precedes --ai-referee', () => {
    const args = parseArgs(['--no-ai-referee', '--ai-referee']);
    expect(args.noAiReferee).toBe(true);
    expect(args.aiReferee).toBe(false);
    expect(hasArgProblems(args)).toBe(false);
  });

  test('preserves fail-closed precedence alongside other CLI flags', () => {
    const args = parseArgs([
      '--suite',
      'quick',
      '--no-ai-referee',
      '--doctor',
      '--strict',
      '--ai-referee',
    ]);
    expect(args.suite).toBe('quick');
    expect(args.doctor).toBe(true);
    expect(args.strict).toBe(true);
    expect(args.noAiReferee).toBe(true);
    expect(args.aiReferee).toBe(false);
    expect(hasArgProblems(args)).toBe(false);
  });

  test('rejects inline values on --ai-referee without setting the flag', () => {
    for (const value of ['true', 'false', '1']) {
      const args = parseArgs([`--ai-referee=${value}`]);
      expect(args.aiReferee).toBeUndefined();
      expect(args.noAiReferee).toBeUndefined();
      expect(hasArgProblems(args)).toBe(true);
      expect(args.invalidValues).toEqual([
        { arg: '--ai-referee', value, reason: 'takes no value' },
      ]);
    }
  });

  test('rejects inline values on --no-ai-referee without setting the flag', () => {
    const args = parseArgs(['--no-ai-referee=false']);
    expect(args.noAiReferee).toBeUndefined();
    expect(args.aiReferee).toBeUndefined();
    expect(hasArgProblems(args)).toBe(true);
    expect(args.invalidValues).toEqual([
      { arg: '--no-ai-referee', value: 'false', reason: 'takes no value' },
    ]);
  });

  test('suggests --ai-referee and --no-ai-referee for near-miss typos', () => {
    const typoEnable = parseArgs(['--ai-refere']);
    expect(typoEnable.aiReferee).toBeUndefined();
    expect(typoEnable.unknownArgs).toEqual([
      { arg: '--ai-refere', suggestion: '--ai-referee' },
    ]);

    const typoDisable = parseArgs(['--no-ai-refere']);
    expect(typoDisable.noAiReferee).toBeUndefined();
    expect(typoDisable.unknownArgs).toEqual([
      { arg: '--no-ai-refere', suggestion: '--no-ai-referee' },
    ]);
  });

  test('does not let a preceding value flag swallow --ai-referee or --no-ai-referee', () => {
    const withEnable = parseArgs(['--suite', '--ai-referee']);
    expect(withEnable.suite).toBeUndefined();
    expect(withEnable.missingValues).toEqual(['--suite']);
    expect(withEnable.aiReferee).toBe(true);

    const withDisable = parseArgs(['--model', '--no-ai-referee']);
    expect(withDisable.model).toBeUndefined();
    expect(withDisable.missingValues).toEqual(['--model']);
    expect(withDisable.noAiReferee).toBe(true);
    expect(withDisable.aiReferee).toBe(false);
  });
});

describe('cli-args: diagnostics and fatality behavior', () => {
  test('exports POSIX usage exit code 2', () => {
    expect(USAGE_EXIT_CODE).toBe(2);
  });

  test('treats invalid referee flag values as advisory locally and fatal under --strict or CI', () => {
    const advisoryArgs = parseArgs(['--ai-referee=false']);
    expect(argProblemsAreFatal(advisoryArgs, {})).toBe(false);
    expect(argProblemsAreFatal(advisoryArgs, { CI: 'true' })).toBe(true);

    const strictArgs = parseArgs(['--strict', '--ai-referee=false']);
    expect(argProblemsAreFatal(strictArgs, {})).toBe(true);

    const cleanArgs = parseArgs(['--strict', '--ai-referee', '--no-ai-referee']);
    expect(argProblemsAreFatal(cleanArgs, { CI: 'true' })).toBe(false);
    expect(describeArgProblems(cleanArgs, { fatal: true })).toEqual([]);
  });

  test('formats advisory and fatal problem messages clearly', () => {
    const args = parseArgs(['--ai-refere', '--ai-referee=true']);

    const advisoryLines = describeArgProblems(args, { fatal: false });
    expect(advisoryLines).toEqual([
      '[GateTest] Warning: unknown option "--ai-refere" — ignored. Did you mean "--ai-referee"?',
      '[GateTest] Warning: "--ai-referee" takes no value (got "true") — ignored, so the default applies.',
      '[GateTest] Run "gatetest --help" for the full option list.',
    ]);

    const fatalLines = describeArgProblems(args, { fatal: true });
    expect(fatalLines).toEqual([
      '[GateTest] Error: unknown option "--ai-refere" — refused. Did you mean "--ai-referee"?',
      '[GateTest] Error: "--ai-referee" takes no value (got "true") — refused.',
      '[GateTest] Usage error: arguments that cannot be applied are fatal under --strict and in CI (exit 2). Nothing was scanned.',
      '[GateTest] Run "gatetest --help" for the full option list.',
    ]);
  });
});

describe('cli-args: core flag parsing and projectPathProblem', () => {
  test('applies compound boolean flags and constant aliases', () => {
    const doctorQuick = parseArgs(['--doctor-quick', '--json']);
    expect(doctorQuick.doctorQuick).toBe(true);
    expect(doctorQuick.doctor).toBe(true);
    expect(doctorQuick.format).toBe('json');
    expect(hasArgProblems(doctorQuick)).toBe(false);

    const sovereign = parseArgs(['--sovereign']);
    expect(sovereign.sovereign).toBe(true);
    expect(sovereign.enforceStanding).toBe(true);
    expect(sovereign.offline).toBe(true);
    expect(sovereign.noTelemetry).toBe(true);
  });

  test('validates closed-set, list, integer, and float01 flags', () => {
    const valid = parseArgs([
      '--format=text',
      '--module=sec,lint',
      '--module',
      'perf',
      '--budget=90',
      '--confidence-threshold=0.75',
    ]);
    expect(valid.format).toBe('text');
    expect(valid.modules).toEqual(['sec', 'lint', 'perf']);
    expect(valid.module).toBe('sec,lint,perf');
    expect(valid.budget).toBe(90);
    expect(valid.confidenceThreshold).toBe(0.75);
    expect(hasArgProblems(valid)).toBe(false);

    const invalid = parseArgs([
      '--format=yaml',
      '--module=,',
      '--file=,',
      '--budget=abc',
      '--confidence-threshold=1.5',
    ]);
    expect(invalid.format).toBeUndefined();
    expect(invalid.modules).toBeUndefined();
    expect(invalid.emptyLists).toEqual([
      { arg: '--module', value: ',', reason: 'names no module' },
    ]);
    expect(invalid.invalidValues).toEqual([
      { arg: '--format', value: 'yaml', reason: 'expects one of: json, text' },
      { arg: '--file', value: ',', reason: 'expects a path' },
      { arg: '--budget', value: 'abc', reason: 'expects a number' },
      { arg: '--confidence-threshold', value: '1.5', reason: 'expects a number between 0 and 1' },
    ]);
  });

  test('validates project paths with injectable fsImpl', () => {
    expect(projectPathProblem('')).toBe('--project needs a path');
    expect(projectPathProblem('   ')).toBe('--project needs a path');

    const enoentFs = {
      statSync() {
        const err = new Error('missing');
        err.code = 'ENOENT';
        throw err;
      },
    };
    expect(projectPathProblem('/nonexistent/project', enoentFs)).toMatch(
      /^project path does not exist: /
    );

    const eaccesFs = {
      statSync() {
        throw new Error('EACCES: permission denied');
      },
    };
    expect(projectPathProblem('/locked/project', eaccesFs)).toContain(
      'EACCES: permission denied'
    );

    const fileFs = {
      statSync() {
        return { isDirectory: () => false };
      },
    };
    expect(projectPathProblem('/some/file.js', fileFs)).toMatch(
      /^project path is not a directory: /
    );

    const dirFs = {
      statSync() {
        return { isDirectory: () => true };
      },
    };
    expect(projectPathProblem('/valid/project', dirFs)).toBeNull();
  });
});
