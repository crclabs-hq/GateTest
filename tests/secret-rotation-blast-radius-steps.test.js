const { describe, test, expect, beforeEach, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SecretRotationModule = require('../src/modules/secret-rotation');
const { rotationStepsFor, rotationProviderFor } = SecretRotationModule;

const DAY_MS = 24 * 60 * 60 * 1000;

// Assembled at runtime so this file holds no credential-shaped literal.
const FAKE_AWS_KEY = ['AKIA', 'Q7RZ2M9XKD4HTB6W'].join('');

function makeJwt(payload, signature = 'a'.repeat(43)) {
  const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return [encode({ alg: 'HS256', typ: 'JWT' }), encode(payload), signature].join('.');
}

function makeResult() {
  const checks = [];
  return {
    checks,
    addCheck(name, passed, details) {
      checks.push({ name, passed, ...details });
    },
  };
}

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-rotation-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(rel, content, ageDays = 0) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  if (ageDays > 0) {
    const when = new Date(Date.now() - ageDays * DAY_MS);
    fs.utimesSync(full, when, when);
  }
  return full;
}

describe('rotationProviderFor', () => {
  test.each([
    ['aws-access-key', 'aws'],
    ['aws-secret', 'aws'],
    ['github-pat', 'github'],
    ['github-fine', 'github'],
    ['stripe-live', 'stripe'],
    ['stripe-webhook', 'stripe'],
    ['slack-token', 'slack'],
    ['google-api', 'generic'],
    ['private-key', 'generic'],
  ])('maps %s to %s', (type, provider) => {
    expect(rotationProviderFor(type)).toBe(provider);
  });

  test('matches the type case-insensitively', () => {
    expect(rotationProviderFor('AWS-Access-Key')).toBe('aws');
    expect(rotationProviderFor('GitHub-PAT')).toBe('github');
  });

  test('falls back to generic for missing types', () => {
    expect(rotationProviderFor(undefined)).toBe('generic');
    expect(rotationProviderFor(null)).toBe('generic');
    expect(rotationProviderFor('')).toBe('generic');
  });
});

describe('rotationStepsFor', () => {
  test.each([
    ['aws-access-key', 'aws', /CloudTrail/],
    ['github-pat', 'github', /Revoke the token at GitHub/],
    ['stripe-live', 'stripe', /Stripe Dashboard/],
    ['slack-token', 'slack', /OAuth & Permissions/],
    ['npm-token', 'generic', /service that issued it/],
  ])('returns provider-specific steps for %s', (type, provider, expected) => {
    const out = rotationStepsFor(type);
    expect(out.provider).toBe(provider);
    expect(out.steps.join('\n')).toMatch(expected);
  });

  test('returns a copy so callers cannot corrupt the shared table', () => {
    const first = rotationStepsFor('aws-access-key');
    const original = first.steps.slice();
    first.steps.length = 0;
    first.steps.push('tampered');

    expect(rotationStepsFor('aws-access-key').steps).toEqual(original);
  });
});

describe('credential detection', () => {
  function scan(rel, content) {
    const file = write(rel, content);
    return new SecretRotationModule()._scanForSecrets(file, root, null);
  }

  test('reports kind and line without echoing the secret value', () => {
    const hits = scan('notes.txt', `first line\nkey=${FAKE_AWS_KEY}\n`);

    expect(hits).toEqual([{ kind: 'aws-access-key', rel: 'notes.txt', line: 2 }]);
    expect(JSON.stringify(hits)).not.toContain(FAKE_AWS_KEY);
  });

  test('reports one hit per kind per line', () => {
    const hits = scan('notes.txt', `${FAKE_AWS_KEY} ${FAKE_AWS_KEY}\n`);
    expect(hits).toHaveLength(1);
  });

  test('flags a live-looking JWT pasted into documentation', () => {
    const token = makeJwt({ sub: 'svc-billing' });
    const hits = scan('README.md', `Authorization: Bearer ${token}\n`);
    expect(hits.map((h) => h.kind)).toEqual(['jwt']);
  });

  test('skips expired and sample-identity JWTs', () => {
    const expired = makeJwt({ sub: 'svc-billing', exp: 1000 });
    const sample = makeJwt({ sub: '1234567890' });
    expect(scan('README.md', `${expired}\n${sample}\n`)).toEqual([]);
  });
});

describe('last-modified lookup', () => {
  test('prefers the git author time', () => {
    const file = write('app.txt', 'x');
    const mod = new SecretRotationModule();
    mod._execFile = () => ({ exitCode: 0, stdout: '1700000000\n' });

    expect(mod._lastModifiedMs(file, root, true)).toBe(1700000000 * 1000);
  });

  test('falls back to mtime when git log fails', () => {
    const file = write('app.txt', 'x', 10);
    const mod = new SecretRotationModule();
    mod._execFile = () => ({ exitCode: 1, stdout: '' });

    expect(mod._lastModifiedMs(file, root, true)).toBe(fs.statSync(file).mtimeMs);
  });

  test('returns null when the file cannot be dated', () => {
    const mod = new SecretRotationModule();
    expect(mod._lastModifiedMs(path.join(root, 'missing'), root, false)).toBeNull();
  });
});

describe('run: age thresholds', () => {
  async function runWithAge(ageDays) {
    write('src/config.js', `const key = '${FAKE_AWS_KEY}';\n`, ageDays);
    const mod = new SecretRotationModule();
    mod._isGitRepo = () => false;
    const result = makeResult();
    await mod.run(result, { projectRoot: root });
    return result.checks;
  }

  test('raises an error for a stale credential', async () => {
    const checks = await runWithAge(120);
    const finding = checks.find((c) => c.name === 'secret-rotation:stale:aws-access-key:src/config.js:1');

    expect(finding).toMatchObject({ passed: false, severity: 'error', ageDays: 120 });
  });

  test('raises a warning for an aging credential', async () => {
    const checks = await runWithAge(45);
    const finding = checks.find((c) => c.name === 'secret-rotation:aging:aws-access-key:src/config.js:1');

    expect(finding).toMatchObject({ passed: false, severity: 'warning', ageDays: 45 });
  });

  test('does not flag a recently modified credential', async () => {
    const checks = await runWithAge(5);

    expect(checks.filter((c) => c.passed === false)).toEqual([]);
    expect(checks.find((c) => c.name === 'secret-rotation:summary').message).toContain('1 credential(s)');
  });
});

describe('env drift', () => {
  function drift() {
    const result = makeResult();
    const count = new SecretRotationModule()._checkEnvDrift(root, result);
    return { count, checks: result.checks };
  }

  test('reports variables missing on either side', () => {
    write('.env', 'SHARED=1\nONLY_REAL=2\n');
    write('.env.example', '# comment\nSHARED=\nONLY_EXAMPLE=\n');

    const { count, checks } = drift();

    expect(count).toBe(2);
    expect(checks.map((c) => [c.name, c.severity])).toEqual([
      ['secret-rotation:env-drift:missing-from-example:ONLY_REAL', 'warning'],
      ['secret-rotation:env-drift:missing-from-env:ONLY_EXAMPLE', 'info'],
    ]);
  });

  test('flags a quoted example value shaped like a real credential', () => {
    write('.env', 'AWS_KEY=x\n');
    write('.env.example', `AWS_KEY="${FAKE_AWS_KEY}"\n`);

    const { checks } = drift();

    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({
      name: 'secret-rotation:example-shaped-like-real:AWS_KEY',
      kind: 'aws-access-key',
      severity: 'warning',
    });
  });

  test('notes a missing example file', () => {
    write('.env', 'TOKEN=x\n');

    const { count, checks } = drift();

    expect(count).toBe(1);
    expect(checks[0].name).toBe('secret-rotation:no-example');
  });

  test('is silent when there are no env files', () => {
    expect(drift()).toEqual({ count: 0, checks: [] });
  });
});
