'use strict';

/**
 * KI 171(3) control-pair tests for SqlMigrationsModule diff-only & history guard.
 *
 * Proves:
 *  - Explicit diff/PR context (`config.addedFiles` / `config.changedFiles`) judges
 *    only newly added/changed migrations and records skipped historical count.
 *  - Whole-repo git scans with proven history (`origin/main` or `config.since`)
 *    produce 0 errors and 0 warnings on already-applied migrations (including
 *    `set-notnull`, `concurrent-in-tx`, non-concurrent indexes, renames, type
 *    changes, and validating constraints), while catching every defect on newly
 *    added migrations.
 *  - Clean newly added migrations produce 0 errors/warnings.
 *  - Directories without `.git` and without diff context still enforce (no silent skips).
 */
// Covers positive/adjacent/negative diff-scope controls for sql:set-notnull,
// sql:concurrent-in-tx, and sql:index-not-concurrent (history-guard behavior,
// not a Doctrine 16 standing promotion).
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const SqlMigrationsModule = require('../src/modules/sql-migrations');

const UNSAFE_SET_NOTNULL = 'ALTER TABLE users ALTER COLUMN email SET NOT NULL;\n';
const UNSAFE_FULL_HISTORY = [
  'ALTER TABLE users ALTER COLUMN email SET NOT NULL;',
  'ALTER TABLE users DROP COLUMN legacy_token;',
  'BEGIN;',
  'CREATE INDEX CONCURRENTLY idx_hist_bad ON users (email);',
  'COMMIT;',
  'CREATE INDEX idx_hist_plain ON users (created_at);',
  'DROP INDEX idx_hist_old;',
  'ALTER TABLE users RENAME COLUMN bio TO profile_bio;',
  'ALTER TABLE users ALTER COLUMN status TYPE TEXT;',
  'ALTER TABLE users ADD CONSTRAINT chk_users_age CHECK (age >= 0);',
  'DROP TABLE tmp_import_stage;',
  '',
].join('\n');
const CLEAN_MIGRATION = [
  'ALTER TABLE users ADD COLUMN nickname TEXT NULL;',
  'CREATE INDEX CONCURRENTLY idx_users_nickname ON users (nickname);',
  '',
].join('\n');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function git(dir, ...args) {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], {
    cwd: dir,
    stdio: 'pipe',
  }).toString().trim();
}

function initRepoWithRemote(root, name) {
  const bare = path.join(root, `${name}.git`);
  const dir = path.join(root, name);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'remote', 'add', 'origin', bare);
  writeFile(dir, 'package.json', '{"name":"ki171-fixture","version":"1.0.0"}\n');
  writeFile(dir, 'migrations/001_applied_history.sql', UNSAFE_FULL_HISTORY);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'historical applied migration');
  git(dir, 'push', '-q', 'origin', 'main');
  git(dir, 'fetch', '-q', 'origin');
  git(dir, 'remote', 'set-head', 'origin', 'main');
  return dir;
}

async function scan(config) {
  const result = makeResult();
  await new SqlMigrationsModule().run(result, config);
  const findings = result.checks.filter((c) => !c.passed && (c.severity === 'error' || c.severity === 'warning'));
  const errors = findings.filter((c) => c.severity === 'error');
  const warnings = findings.filter((c) => c.severity === 'warning');
  return { checks: result.checks, findings, errors, warnings };
}

describe('KI 171(3) — sqlMigrations diff-only & history guard', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ki171-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('POSITIVE + NEGATIVE control (addedFiles): flags newly added SET NOT NULL while skipping historical migration', async () => {
    writeFile(tmp, 'migrations/001_old.sql', UNSAFE_FULL_HISTORY);
    writeFile(tmp, 'migrations/002_new.sql', UNSAFE_SET_NOTNULL);

    const r = await scan({ projectRoot: tmp, addedFiles: ['migrations/002_new.sql'] });
    assert.strictEqual(r.errors.length, 1);
    assert.strictEqual(r.warnings.length, 0);
    assert.match(r.errors[0].name, /^sql:set-notnull:migrations\/002_new\.sql:/);
    const summary = r.checks.find((c) => c.name === 'sql:summary');
    assert.ok(summary);
    assert.strictEqual(summary.historicalSkipped, 1);
    assert.match(summary.message, /1 historical migration\(s\) skipped/);
  });

  it('ADJACENT control (changedFiles): clean newly added migration stays quiet despite unsafe historical migration', async () => {
    writeFile(tmp, 'migrations/001_old.sql', UNSAFE_FULL_HISTORY);
    const cleanAbs = writeFile(tmp, 'migrations/002_clean.sql', CLEAN_MIGRATION);

    const r = await scan({ projectRoot: tmp, changedFiles: [cleanAbs] });
    assert.strictEqual(r.errors.length, 0);
    assert.strictEqual(r.warnings.length, 0);
    const summary = r.checks.find((c) => c.name === 'sql:summary');
    assert.strictEqual(summary.historicalSkipped, 1);
  });

  it('NEGATIVE control (non-migration PR / empty diff): untouched historical migrations emit 0 errors/warnings and disclose skip count', async () => {
    writeFile(tmp, 'migrations/001_old.sql', UNSAFE_FULL_HISTORY);
    writeFile(tmp, 'src/app.js', 'export const ok = true;\n');

    for (const cfg of [
      { projectRoot: tmp, changedFiles: ['src/app.js'] },
      { projectRoot: tmp, addedFiles: [] },
    ]) {
      const r = await scan(cfg);
      assert.strictEqual(r.findings.length, 0);
      const noFiles = r.checks.find((c) => c.name === 'sql:no-files');
      assert.ok(noFiles && noFiles.passed === true);
      assert.strictEqual(noFiles.historicalSkipped, 1);
      assert.match(noFiles.message, /1 historical migration\(s\) skipped/);
    }
  });

  it('WHOLE-REPO git scan (control pair): applied history on origin/main emits 0 errors & 0 warnings; newly added branch migration fires', async () => {
    const dir = initRepoWithRemote(tmp, 'repo-git');
    git(dir, 'checkout', '-q', '-b', 'feat/add-migration');

    // Negative control: branch changes app code only — historical migration with SET NOT NULL + concurrent-in-tx + non-concurrent index stays quiet
    writeFile(dir, 'src/feature.js', 'module.exports = 1;\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'app change only');

    const histOnly = await scan({ projectRoot: dir });
    assert.strictEqual(histOnly.errors.length, 0, `unexpected errors on applied history: ${JSON.stringify(histOnly.errors)}`);
    assert.strictEqual(histOnly.warnings.length, 0, `unexpected warnings on applied history: ${JSON.stringify(histOnly.warnings)}`);
    const note = histOnly.checks.find((c) => c.name === 'sql:historical-destructive');
    assert.ok(note && note.severity === 'info', 'grouped advisory history note should be emitted');
    const histSummary = histOnly.checks.find((c) => c.name === 'sql:summary');
    assert.strictEqual(histSummary.historicalSkipped, 1);

    // Adjacent control: add a clean migration on the branch — still 0 errors and 0 warnings
    writeFile(dir, 'migrations/002_safe_new.sql', CLEAN_MIGRATION);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'add clean migration');

    const cleanAdded = await scan({ projectRoot: dir });
    assert.strictEqual(cleanAdded.errors.length, 0);
    assert.strictEqual(cleanAdded.warnings.length, 0);

    // Positive control: add an unsafe migration on the branch — ONLY the new migration fires
    writeFile(dir, 'migrations/003_unsafe_new.sql', [
      'ALTER TABLE users ALTER COLUMN email SET NOT NULL;',
      'BEGIN;',
      'CREATE INDEX CONCURRENTLY idx_new_bad ON users (email);',
      'COMMIT;',
      'CREATE INDEX idx_new_plain ON users (id);',
      '',
    ].join('\n'));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'add unsafe migration');

    const unsafeAdded = await scan({ projectRoot: dir });
    assert.strictEqual(unsafeAdded.errors.length, 2);
    assert.strictEqual(unsafeAdded.warnings.length, 1);
    for (const f of unsafeAdded.findings) {
      assert.strictEqual(f.file, 'migrations/003_unsafe_new.sql');
    }
    assert.ok(unsafeAdded.errors.some((e) => e.name.startsWith('sql:set-notnull:migrations/003_unsafe_new.sql:')));
    assert.ok(unsafeAdded.errors.some((e) => e.name.startsWith('sql:concurrent-in-tx:migrations/003_unsafe_new.sql:')));
    assert.ok(unsafeAdded.warnings.some((w) => w.name.startsWith('sql:index-not-concurrent:migrations/003_unsafe_new.sql:')));
  });

  it('WHOLE-REPO git scan with config.since: judges only migrations added after base ref', async () => {
    const dir = path.join(tmp, 'local-since');
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    git(dir, 'config', 'user.email', 'test@example.invalid');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'commit.gpgsign', 'false');
    writeFile(dir, 'migrations/001_hist.sql', UNSAFE_FULL_HISTORY);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'initial applied migration');
    writeFile(dir, 'migrations/002_new.sql', UNSAFE_SET_NOTNULL);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'new migration');

    const r = await scan({ projectRoot: dir, since: 'HEAD~1' });
    assert.strictEqual(r.errors.length, 1);
    assert.strictEqual(r.warnings.length, 0);
    assert.strictEqual(r.errors[0].file, 'migrations/002_new.sql');
  });

  it('NO-GIT directory without diff context still checks all migrations (zero silent skips)', async () => {
    writeFile(tmp, 'migrations/001_only.sql', UNSAFE_SET_NOTNULL);
    const r = await scan({ projectRoot: tmp });
    assert.strictEqual(r.errors.length, 1);
    assert.match(r.errors[0].name, /^sql:set-notnull:/);
    assert.ok(r.checks.some((c) => c.name === 'sql:historical-destructive-unproven'));
  });
});
