import { describe, expect, test } from 'bun:test';
import {
  GATING_MODE_NOTE,
  configIgnoredLine,
  describeUnknownKey,
  editDistance,
  findUnknownKeys,
  nearestKey,
  normalizeSeverity,
} from '../core/config-keys.js';

const SCANNING_NOTE =
  'no effect; continuous scanning is driven by git-host webhooks or scheduled CI workflows, not .gatetest.json';

function makeSchema(overrides = {}) {
  const defaults = {
    reporting: { format: 'text', verbose: false },
    gate: { failOnError: true, maxWarnings: 0 },
    flaky: { retries: 0 },
    incremental: { enabled: false },
    paths: { root: '.' },
    ci: { annotations: true },
    dependencyPolicy: { allowDeprecated: false },
    modules: { lint: { enabled: true } },
    thresholds: {},
    suites: {},
    ignore: { paths: [] },
    maxFileSize: 1048576,
    ...overrides.defaults,
  };
  const rootKeys = overrides.rootKeys || new Set(Object.keys(defaults));
  const moduleNames = overrides.moduleNames || new Set(['secrets', 'lint', 'deps']);
  return { rootKeys, defaults, moduleNames };
}

describe('normalizeSeverity', () => {
  test('returns canonical severity words and resolves warn alias', () => {
    expect(normalizeSeverity('error')).toBe('error');
    expect(normalizeSeverity('warning')).toBe('warning');
    expect(normalizeSeverity('info')).toBe('info');
    expect(normalizeSeverity('warn')).toBe('warning');
  });

  test('returns null for unknown strings, wrong casing, and non-strings', () => {
    expect(normalizeSeverity('fatal')).toBeNull();
    expect(normalizeSeverity('ERROR')).toBeNull();
    expect(normalizeSeverity('WARN')).toBeNull();
    expect(normalizeSeverity('')).toBeNull();
    expect(normalizeSeverity(null)).toBeNull();
    expect(normalizeSeverity(undefined)).toBeNull();
    expect(normalizeSeverity(1)).toBeNull();
    expect(normalizeSeverity({})).toBeNull();
  });
});

describe('editDistance', () => {
  test('computes zero for identical strings case-insensitively', () => {
    expect(editDistance('gate', 'gate')).toBe(0);
    expect(editDistance('Gate', 'gAtE')).toBe(0);
  });

  test('handles empty strings, insertions, deletions, substitutions, and adjacent swaps', () => {
    expect(editDistance('', 'abc')).toBe(3);
    expect(editDistance('abc', '')).toBe(3);
    expect(editDistance('gate', 'gates')).toBe(1);
    expect(editDistance('gates', 'gate')).toBe(1);
    expect(editDistance('gate', 'gote')).toBe(1);
    expect(editDistance('gate', 'gaet')).toBe(1);
    expect(editDistance('reporting', 'reproting')).toBe(1);
    expect(editDistance('abc', 'xyz')).toBe(3);
  });
});

describe('nearestKey', () => {
  test('returns closest candidate within typo distance budget', () => {
    expect(nearestKey('gaet', ['gate', 'reporting', 'modules'])).toBe('gate');
    expect(nearestKey('reproting', ['gate', 'reporting', 'modules'])).toBe('reporting');
    expect(nearestKey('cd', ['ci', 'gate'])).toBe('ci');
  });

  test('returns null when no candidate is close enough or candidates are empty', () => {
    expect(nearestKey('completelyDifferent', ['gate', 'ci'])).toBeNull();
    expect(nearestKey('xx', ['ci', 'gate'])).toBeNull();
    expect(nearestKey('gate', [])).toBeNull();
  });
});

describe('findUnknownKeys', () => {
  test('returns empty array for valid configs and non-plain-object inputs', () => {
    const schema = makeSchema();
    expect(findUnknownKeys(null, schema)).toEqual([]);
    expect(findUnknownKeys(undefined, schema)).toEqual([]);
    expect(findUnknownKeys([], schema)).toEqual([]);
    expect(findUnknownKeys('invalid', schema)).toEqual([]);

    const validConfig = {
      $schema: 'https://example.com/schema.json',
      gate: { failOnError: true, $comment: 'strict' },
      reporting: { format: 'text' },
      modules: {
        $comment: 'per-module overrides',
        secrets: { severity: 'warn' },
        lint: { severity: 'error' },
        deps: { severity: 'info' },
      },
      ignore: { $comment: 'build output', paths: ['dist/**'] },
      thresholds: { customScore: 95 },
      suites: { smoke: { files: ['test/**'] } },
      maxFileSize: { js: 500000 },
    };
    expect(findUnknownKeys(validConfig, schema)).toEqual([]);
  });

  test('reports removed scanning block with no-effect webhook/CI note and no misleading hint', () => {
    const baseSchema = makeSchema();
    // Include a close root key to verify KEY_NOTES suppresses nearestKey hints.
    const schema = makeSchema({
      rootKeys: new Set([...baseSchema.rootKeys, 'scannings']),
    });

    expect(findUnknownKeys({ scanning: { enabled: true, schedule: 'daily' } }, schema)).toEqual([
      {
        path: 'scanning',
        hint: null,
        note: SCANNING_NOTE,
      },
    ]);
  });

  test('reports explicit root key hints and notes for gating, severity, output, artifacts, and bare module names', () => {
    const schema = makeSchema();

    expect(findUnknownKeys({ gating: { failOnError: true } }, schema)).toEqual([
      { path: 'gating', hint: 'gate', note: null },
    ]);

    expect(findUnknownKeys({ gating: { mode: 'advisory' } }, schema)).toEqual([
      { path: 'gating', hint: 'gate', note: GATING_MODE_NOTE },
    ]);

    expect(findUnknownKeys({ severity: 'error' }, schema)).toEqual([
      { path: 'severity', hint: 'modules.<name>.severity', note: null },
    ]);

    expect(findUnknownKeys({ output: 'sarif', artifacts: 'out/' }, schema)).toEqual([
      { path: 'output', hint: null, note: 'no equivalent; use --sarif/--junit' },
      { path: 'artifacts', hint: null, note: 'no equivalent; use --sarif/--junit' },
    ]);

    expect(findUnknownKeys({ secrets: { enabled: false } }, schema)).toEqual([
      { path: 'secrets', hint: 'modules.secrets', note: null },
    ]);
  });

  test('reports root typos with nearestKey hints and unrelated root keys with null hint', () => {
    const schema = makeSchema();
    expect(findUnknownKeys({ reproting: {}, zzzUnknown: 1 }, schema)).toEqual([
      { path: 'reproting', hint: 'reporting', note: null },
      { path: 'zzzUnknown', hint: null, note: null },
    ]);
  });

  test('checks closed sections for nested typos and dotted KEY_NOTES overrides', () => {
    const schema = makeSchema();
    const result = findUnknownKeys(
      {
        reporting: { formats: ['sarif'], verbsoe: true, $note: 'ignored' },
        gate: { failOnEror: true, bogusFlag: 1 },
        ci: 'not-an-object',
      },
      schema,
    );

    expect(result).toEqual([
      { path: 'reporting.formats', hint: null, note: 'no effect; use --sarif/--junit' },
      { path: 'reporting.verbsoe', hint: 'reporting.verbose', note: null },
      { path: 'gate.failOnEror', hint: 'gate.failOnError', note: null },
      { path: 'gate.bogusFlag', hint: null, note: null },
    ]);
  });

  test('checks modules for unknown module names and invalid severity values', () => {
    const schema = makeSchema();
    const result = findUnknownKeys(
      {
        modules: {
          secerts: { enabled: true },
          lint: { severity: 'critical' },
          deps: { severity: 2 },
          secrets: { severity: 'warning' },
          $comment: { severity: 'invalid-ignored' },
        },
      },
      schema,
    );

    expect(result).toEqual([
      { path: 'modules.secerts', hint: 'modules.secrets', note: null },
      {
        path: 'modules.lint.severity',
        hint: null,
        note: 'value "critical" is not one of error, warning, info (or "warn"); it is ignored',
      },
      {
        path: 'modules.deps.severity',
        hint: null,
        note: 'value 2 is not one of error, warning, info (or "warn"); it is ignored',
      },
    ]);
  });

  test('skips unknown module name checks when schema has no known modules while still validating severities', () => {
    const schema = makeSchema({
      defaults: { modules: {} },
      moduleNames: new Set(),
    });

    const result = findUnknownKeys(
      {
        modules: {
          custom: { severity: null },
        },
      },
      schema,
    );

    expect(result).toEqual([
      {
        path: 'modules.custom.severity',
        hint: null,
        note: 'value null is not one of error, warning, info (or "warn"); it is ignored',
      },
    ]);
  });

  test('validates that ignore only accepts paths as a child key', () => {
    const schema = makeSchema();
    expect(findUnknownKeys({ ignore: { path: ['dist/**'], rules: ['r1'] } }, schema)).toEqual([
      { path: 'ignore.path', hint: 'ignore.paths', note: null },
      { path: 'ignore.rules', hint: null, note: null },
    ]);
    expect(findUnknownKeys({ ignore: ['dist/**'] }, schema)).toEqual([]);
  });
});

describe('describeUnknownKey', () => {
  test('formats entries with and without hints and notes', () => {
    expect(describeUnknownKey({ path: 'gating', hint: 'gate', note: null })).toBe(
      'gating (did you mean "gate"?)',
    );
    expect(describeUnknownKey({ path: 'gating', hint: 'gate', note: GATING_MODE_NOTE })).toBe(
      `gating (did you mean "gate"?). ${GATING_MODE_NOTE}`,
    );
    expect(describeUnknownKey({ path: 'scanning', hint: null, note: SCANNING_NOTE })).toBe(
      `scanning (no equivalent in this version). ${SCANNING_NOTE}`,
    );
    expect(describeUnknownKey({ path: 'mystery', hint: null, note: null })).toBe(
      'mystery (no equivalent in this version)',
    );
  });
});

describe('configIgnoredLine', () => {
  test('returns null when no unknown keys are present', () => {
    expect(configIgnoredLine(null)).toBeNull();
    expect(configIgnoredLine(undefined)).toBeNull();
    expect(configIgnoredLine({})).toBeNull();
    expect(configIgnoredLine({ unknownKeys: [] })).toBeNull();
  });

  test('formats count and comma-separated unknown key paths', () => {
    expect(configIgnoredLine({ unknownKeys: ['scanning'] })).toBe(
      'config: 1 keys not recognised and ignored: scanning',
    );
    expect(configIgnoredLine({ unknownKeys: ['scanning', 'reporting.formats'] })).toBe(
      'config: 2 keys not recognised and ignored: scanning, reporting.formats',
    );
  });
});
