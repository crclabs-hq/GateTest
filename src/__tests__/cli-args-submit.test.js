'use strict';

const { describe, test, expect } = require('bun:test');
const {
  KNOWN_FLAGS,
  parseArgs,
  argProblemsAreFatal,
  describeArgProblems,
  projectPathProblem,
} = require('../core/cli-args');

describe('cli-args --submit flags (GT-F.240)', () => {
  test('registers --submit, --submit-url, and --submit-repo in KNOWN_FLAGS', () => {
    expect(KNOWN_FLAGS).toContain('--submit');
    expect(KNOWN_FLAGS).toContain('--submit-url');
    expect(KNOWN_FLAGS).toContain('--submit-repo');
  });

  test('parses --submit boolean flag with --submit-url and --submit-repo space-separated values', () => {
    const args = parseArgs([
      '--submit',
      '--submit-url',
      'https://intake.example.com/v1/estate',
      '--submit-repo',
      'acme/billing-api',
    ]);

    expect(args).toEqual({
      submit: true,
      submitUrl: 'https://intake.example.com/v1/estate',
      submitRepo: 'acme/billing-api',
    });
    expect(args.unknownArgs).toBeUndefined();
    expect(args.missingValues).toBeUndefined();
    expect(args.invalidValues).toBeUndefined();
  });

  test('parses --submit-url and --submit-repo in --flag=value form including query params with =', () => {
    const args = parseArgs([
      '--submit',
      '--submit-url=https://intake.example.com/v1/estate?env=prod&mode=full',
      '--submit-repo=acme/web-app',
    ]);

    expect(args.submit).toBe(true);
    expect(args.submitUrl).toBe('https://intake.example.com/v1/estate?env=prod&mode=full');
    expect(args.submitRepo).toBe('acme/web-app');
    expect(args.invalidValues).toBeUndefined();
  });

  test('rejects inline value passed to boolean --submit flag', () => {
    const args = parseArgs(['--submit=false']);

    expect(args.submit).toBeUndefined();
    expect(args.invalidValues).toEqual([
      { arg: '--submit', value: 'false', reason: 'takes no value' },
    ]);
  });

  test('reports missing values for --submit-url and --submit-repo at end of argv', () => {
    const urlArgs = parseArgs(['--submit-url']);
    expect(urlArgs.submitUrl).toBeUndefined();
    expect(urlArgs.missingValues).toEqual(['--submit-url']);

    const repoArgs = parseArgs(['--submit-repo']);
    expect(repoArgs.submitRepo).toBeUndefined();
    expect(repoArgs.missingValues).toEqual(['--submit-repo']);
  });

  test('does not swallow the following --flag as a value for --submit-url or --submit-repo', () => {
    const args = parseArgs(['--submit-url', '--submit', '--submit-repo', '--bogus-unknown-xyz']);

    expect(args.submit).toBe(true);
    expect(args.submitUrl).toBeUndefined();
    expect(args.submitRepo).toBeUndefined();
    expect(args.missingValues).toEqual(['--submit-url', '--submit-repo']);
    expect(args.unknownArgs).toEqual([
      { arg: '--bogus-unknown-xyz', suggestion: null },
    ]);
  });

  test('suggests closest submit flag on near-miss typos', () => {
    const args = parseArgs(['--submitt', '--submit-urll', '--submit-reop']);

    expect(args.unknownArgs).toEqual([
      { arg: '--submitt', suggestion: '--submit' },
      { arg: '--submit-urll', suggestion: '--submit-url' },
      { arg: '--submit-reop', suggestion: '--submit-repo' },
    ]);
  });
});

describe('cli-args core parsing behavior', () => {
  test('expands compound boolean flags via also and constant mappings', () => {
    const sovereignArgs = parseArgs(['--sovereign']);
    expect(sovereignArgs).toEqual({
      sovereign: true,
      enforceStanding: true,
      offline: true,
      noTelemetry: true,
    });

    const quickDoctorArgs = parseArgs(['--doctor-quick', '--json']);
    expect(quickDoctorArgs).toEqual({
      doctorQuick: true,
      doctor: true,
      format: 'json',
    });
  });

  test('enforces fail-closed precedence when --no-ai-referee is paired with --ai-referee', () => {
    const firstOrder = parseArgs(['--ai-referee', '--no-ai-referee']);
    expect(firstOrder.aiReferee).toBe(false);
    expect(firstOrder.noAiReferee).toBe(true);

    const reverseOrder = parseArgs(['--no-ai-referee', '--ai-referee']);
    expect(reverseOrder.aiReferee).toBe(false);
    expect(reverseOrder.noAiReferee).toBe(true);
  });

  test('validates closed-set --format values', () => {
    expect(parseArgs(['--format', 'json']).format).toBe('json');
    expect(parseArgs(['--format=text']).format).toBe('text');

    const bad = parseArgs(['--format', 'yaml']);
    expect(bad.format).toBeUndefined();
    expect(bad.invalidValues).toEqual([
      { arg: '--format', value: 'yaml', reason: 'expects one of: json, text' },
    ]);
  });

  test('handles repeatable comma-split append flags and empty selections', () => {
    const ok = parseArgs(['--module', 'sec,perf', '--module', 'lint', '--file', 'a.js,b.js', '--files', 'c.js']);
    expect(ok.modules).toEqual(['sec', 'perf', 'lint']);
    expect(ok.module).toBe('sec,perf,lint');
    expect(ok.files).toEqual(['a.js', 'b.js', 'c.js']);

    const emptyModule = parseArgs(['--module', ' , ']);
    expect(emptyModule.module).toBeUndefined();
    expect(emptyModule.emptyLists).toEqual([
      { arg: '--module', value: ' , ', reason: 'names no module' },
    ]);

    const emptyFile = parseArgs(['--file', ',']);
    expect(emptyFile.files).toBeUndefined();
    expect(emptyFile.invalidValues).toEqual([
      { arg: '--file', value: ',', reason: 'expects a path' },
    ]);
  });

  test('validates int and float01 numeric flags', () => {
    const valid = parseArgs(['--budget', '45', '--confidence-threshold=0.75']);
    expect(valid.budget).toBe(45);
    expect(valid.confidenceThreshold).toBe(0.75);

    const invalid = parseArgs(['--budget', 'abc', '--confidence-threshold', '1.5']);
    expect(invalid.budget).toBeUndefined();
    expect(invalid.confidenceThreshold).toBeUndefined();
    expect(invalid.invalidValues).toEqual([
      { arg: '--budget', value: 'abc', reason: 'expects a number' },
      { arg: '--confidence-threshold', value: '1.5', reason: 'expects a number between 0 and 1' },
    ]);
  });
});

describe('cli-args diagnostics and fatality rules', () => {
  test('argProblemsAreFatal is advisory locally and fatal under --strict or CI', () => {
    const clean = parseArgs(['--submit', '--strict']);
    expect(argProblemsAreFatal(clean, { CI: 'true', GITHUB_ACTIONS: 'true' })).toBe(false);

    const badLocal = parseArgs(['--submitt']);
    expect(argProblemsAreFatal(badLocal, {})).toBe(false);
    expect(argProblemsAreFatal(badLocal, { CI: 'true', GITHUB_ACTIONS: 'true' })).toBe(true);

    const badStrict = parseArgs(['--strict', '--submit-url']);
    expect(argProblemsAreFatal(badStrict, {})).toBe(true);
  });

  test('describeArgProblems formats advisory warnings and fatal errors distinctly', () => {
    expect(describeArgProblems(parseArgs(['--submit']))).toEqual([]);

    const broken = parseArgs(['--submitt', '--submit-url', '--submit=true']);

    const warnings = describeArgProblems(broken, { fatal: false });
    expect(warnings).toEqual([
      '[GateTest] Warning: unknown option "--submitt" \u2014 ignored. Did you mean "--submit"?',
      '[GateTest] Warning: "--submit-url" needs a value \u2014 ignored, so the default applies.',
      '[GateTest] Warning: "--submit" takes no value (got "true") \u2014 ignored, so the default applies.',
      '[GateTest] Run "gatetest --help" for the full option list.',
    ]);

    const errors = describeArgProblems(broken, { fatal: true });
    expect(errors).toEqual([
      '[GateTest] Error: unknown option "--submitt" \u2014 refused. Did you mean "--submit"?',
      '[GateTest] Error: "--submit-url" needs a value \u2014 refused.',
      '[GateTest] Error: "--submit" takes no value (got "true") \u2014 refused.',
      '[GateTest] Usage error: arguments that cannot be applied are fatal under --strict and in CI (exit 2). Nothing was scanned.',
      '[GateTest] Run "gatetest --help" for the full option list.',
    ]);
  });

  test('projectPathProblem validates empty, missing, unreadable, non-directory, and valid paths', () => {
    expect(projectPathProblem('')).toBe('--project needs a path');
    expect(projectPathProblem('   ')).toBe('--project needs a path');

    const enoentFs = {
      statSync() {
        const err = new Error('no such file');
        err.code = 'ENOENT';
        throw err;
      },
    };
    expect(projectPathProblem('./missing-dir', enoentFs)).toContain('project path does not exist:');

    const eaccesFs = {
      statSync() {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      },
    };
    expect(projectPathProblem('./secret-dir', eaccesFs)).toContain('project path cannot be read:');

    const fileFs = {
      statSync() {
        return { isDirectory: () => false };
      },
    };
    expect(projectPathProblem('./file.txt', fileFs)).toContain('project path is not a directory:');

    const dirFs = {
      statSync() {
        return { isDirectory: () => true };
      },
    };
    expect(projectPathProblem('./valid-dir', dirFs)).toBeNull();
  });
});
