'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_LOCKFILE_BUDGET_BYTES,
  KNOWN_LOCKFILE_BASENAMES,
  isLockfilePath,
  createLockfileTextBudget,
} = require('../src/core/lockfile-text-budget');

const MIB = 1024 * 1024;

describe('GT-F.313 lockfile-text 48 MiB budget (KI 256)', () => {
  it('exports the 48 MiB default cap and frozen known lockfile basename list', () => {
    assert.equal(DEFAULT_LOCKFILE_BUDGET_BYTES, 48 * MIB);
    assert.equal(Object.isFrozen(KNOWN_LOCKFILE_BASENAMES), true);
    assert.equal(KNOWN_LOCKFILE_BASENAMES.length, 15);
    for (const name of [
      'package-lock.json',
      'npm-shrinkwrap.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      'bun.lock',
      'poetry.lock',
      'uv.lock',
      'Cargo.lock',
      'composer.lock',
      'Gemfile.lock',
      'go.sum',
      'Podfile.lock',
      'Pipfile.lock',
      'mix.lock',
      'flake.lock',
    ]) {
      assert.ok(KNOWN_LOCKFILE_BASENAMES.includes(name), `missing ${name}`);
      assert.equal(isLockfilePath(name), true);
      assert.equal(isLockfilePath(`packages/sub/${name}`), true);
      assert.equal(isLockfilePath(`packages\\sub\\${name}`), true);
    }
  });

  it('Control 1 (quiet/under cap): admits 10 MiB package-lock.json + 12 MiB pnpm-lock.yaml cleanly', () => {
    const budget = createLockfileTextBudget();
    const r1 = budget.admit('package-lock.json', 10 * MIB);
    const r2 = budget.admit('apps/web/pnpm-lock.yaml', 12 * MIB);

    assert.deepEqual(r1, {
      admitted: true,
      countedAsLockfile: true,
      remainingBytes: 38 * MIB,
    });
    assert.deepEqual(r2, {
      admitted: true,
      countedAsLockfile: true,
      remainingBytes: 26 * MIB,
    });

    const sum = budget.summary();
    assert.equal(sum.capBytes, 48 * MIB);
    assert.equal(sum.usedBytes, 22 * MIB);
    assert.equal(sum.remainingBytes, 26 * MIB);
    assert.equal(sum.status, 'ok');
    assert.deepEqual(sum.truncatedFiles, []);
    assert.equal(sum.notCheckedNotice, null);
    assert.deepEqual(sum.admittedFiles, [
      { path: 'package-lock.json', byteLength: 10 * MIB },
      { path: 'apps/web/pnpm-lock.yaml', byteLength: 12 * MIB },
    ]);
  });

  it('Control 2 (positive/over cap): refuses 3rd 15 MiB yarn.lock with status not_checked and explicit notice', () => {
    const budget = createLockfileTextBudget();
    assert.equal(budget.admit('package-lock.json', 20 * MIB).admitted, true);
    assert.equal(budget.admit('apps/admin/pnpm-lock.yaml', 20 * MIB).admitted, true);

    const refused = budget.admit('yarn.lock', 15 * MIB);
    assert.equal(refused.admitted, false);
    assert.equal(refused.countedAsLockfile, true);
    assert.equal(refused.status, 'not_checked');
    assert.equal(refused.reason, 'lockfile_text_budget_exceeded (48 MiB cap)');
    assert.equal(refused.remainingBytes, 8 * MIB);

    const sum = budget.summary();
    assert.equal(sum.status, 'not_checked');
    assert.equal(sum.usedBytes, 40 * MIB);
    assert.equal(sum.remainingBytes, 8 * MIB);
    assert.equal(sum.admittedFiles.length, 2);
    assert.deepEqual(sum.truncatedFiles, [
      {
        path: 'yarn.lock',
        byteLength: 15 * MIB,
        status: 'not_checked',
        reason: 'lockfile_text_budget_exceeded (48 MiB cap)',
      },
    ]);
    assert.match(sum.notCheckedNotice, /not checked/i);
    assert.ok(sum.notCheckedNotice.includes('yarn.lock'));
    assert.ok(sum.notCheckedNotice.includes('48 MiB'));

    // Second overflow keeps every skipped lockfile named in the notice and returns defensive copies.
    const refused2 = budget.admit('services/rust/Cargo.lock', 9 * MIB);
    assert.equal(refused2.admitted, false);
    assert.equal(refused2.status, 'not_checked');
    const sum2 = budget.summary();
    assert.equal(sum2.truncatedFiles.length, 2);
    assert.ok(sum2.notCheckedNotice.includes('not checked'));
    assert.ok(sum2.notCheckedNotice.includes('yarn.lock'));
    assert.ok(sum2.notCheckedNotice.includes('services/rust/Cargo.lock'));

    sum2.truncatedFiles.pop();
    assert.equal(budget.summary().truncatedFiles.length, 2);
  });

  it('Control 2b (exact boundary): admits a lockfile filling the exact 48 MiB cap, then refuses 1 byte more', () => {
    const budget = createLockfileTextBudget();
    const exact = budget.admit('Cargo.lock', 48 * MIB);
    assert.equal(exact.admitted, true);
    assert.equal(exact.remainingBytes, 0);
    assert.equal(budget.summary().status, 'ok');

    const overflow = budget.admit('go.sum', 1);
    assert.equal(overflow.admitted, false);
    assert.equal(overflow.status, 'not_checked');
    assert.equal(budget.summary().status, 'not_checked');
    assert.ok(budget.summary().notCheckedNotice.includes('go.sum'));
  });

  it('Control 3 (isolation): non-lockfile paths and look-alike segments never consume lockfile budget', () => {
    const nonLockfiles = [
      'src/app.js',
      'docs/package-lock.json.md',
      'docs/my-yarn.lock',
      'package-lock.json/index.js',
      'yarn.lock/',
      'src/package-lock.json\0.js',
    ];
    for (const p of nonLockfiles) {
      assert.equal(isLockfilePath(p), false, `expected ${p} to not match lockfile`);
    }
    assert.equal(isLockfilePath(''), false);
    assert.equal(isLockfilePath(null), false);

    const budget = createLockfileTextBudget();
    const res1 = budget.admit('src/app.js', 64 * MIB);
    const res2 = budget.admit('docs/package-lock.json.md', 64 * MIB);
    assert.deepEqual(res1, { admitted: true, countedAsLockfile: false, remainingBytes: 48 * MIB });
    assert.deepEqual(res2, { admitted: true, countedAsLockfile: false, remainingBytes: 48 * MIB });

    const sum = budget.summary();
    assert.equal(sum.usedBytes, 0);
    assert.equal(sum.remainingBytes, 48 * MIB);
    assert.equal(sum.status, 'ok');
    assert.deepEqual(sum.admittedFiles, []);
    assert.deepEqual(sum.truncatedFiles, []);
  });

  it('Control 4 (validation): negative/NaN byteLength or invalid cap throws RangeError', () => {
    for (const badCap of [0, -1, -MIB, Number.NaN, Number.POSITIVE_INFINITY, 1.5, '48']) {
      assert.throws(() => createLockfileTextBudget({ maxBytes: badCap }), RangeError);
    }
    assert.throws(() => createLockfileTextBudget(null), RangeError);

    const budget = createLockfileTextBudget({ maxBytes: 1024 });
    for (const badSize of [-1, -100, Number.NaN, Number.POSITIVE_INFINITY, 12.5, '10', null]) {
      assert.throws(() => budget.admit('package-lock.json', badSize), RangeError);
      assert.throws(() => budget.admit('src/app.js', badSize), RangeError);
    }
    assert.throws(() => budget.admit('', 10), RangeError);
    assert.throws(() => budget.admit(null, 10), RangeError);
  });

  it('Control 5 (production wiring): snapshot-limits, TarStreamParser, parseTar & fetchPublicRepoSnapshot enforce cumulative lockfile budget without buffering overflow', async () => {
    const zlib = require('node:zlib');
    const snapshotLimits = require('../website/app/lib/snapshot-limits');
    const { TarStreamParser } = require('../website/app/lib/tar-stream-parse');
    const repoSnapshot = require('../website/app/lib/repo-snapshot');

    assert.equal(snapshotLimits.DEFAULT_LOCKFILE_BUDGET_BYTES, 48 * MIB);
    assert.equal(snapshotLimits.createLockfileTextBudget, createLockfileTextBudget);
    assert.equal(repoSnapshot.DEFAULT_LOCKFILE_BUDGET_BYTES, 48 * MIB);

    const makeTarEntry = (name, text) => {
      const data = Buffer.from(text, 'utf8');
      const header = Buffer.alloc(512, 0);
      header.write(name, 0, 100, 'utf8');
      header.write('0000644\0', 100, 8);
      header.write('0000000\0', 108, 8);
      header.write('0000000\0', 116, 8);
      header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12);
      header.write('00000000000\0', 136, 12);
      header.write('        ', 148, 8);
      header.write('0', 156, 1);
      header.write('ustar\0', 257, 6);
      header.write('00', 263, 2);
      let sum = 0;
      for (const b of header) sum += b;
      header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
      const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
      data.copy(padded);
      return Buffer.concat([header, padded]);
    };

    const lockA = '{"name":"a","pad":"' + 'a'.repeat(1200) + '"}\n';
    const lockB = 'lockfileVersion: "9"\n# ' + 'b'.repeat(1200) + '\n';
    const lockOverflow = '# yarn lockfile v1\n# ' + 'c'.repeat(1500) + '\n';
    const srcJs = 'export const ok = 1;\n';
    const tar = Buffer.concat([
      makeTarEntry('repo-f313/package-lock.json', lockA),
      makeTarEntry('repo-f313/packages/app/pnpm-lock.yaml', lockB),
      makeTarEntry('repo-f313/yarn.lock', lockOverflow),
      makeTarEntry('repo-f313/src/index.js', srcJs),
      Buffer.alloc(1024, 0),
    ]);
    const cap = Buffer.byteLength(lockA) + Buffer.byteLength(lockB) + 500;

    // 1. Streaming TarStreamParser: admits lockA + lockB + srcJs; skips yarn.lock with zero buffered text + digest recorded
    const parser = new TarStreamParser({ maxFileBytes: MIB, maxFiles: 100, maxLockfileBudgetBytes: cap });
    parser.push(tar);
    parser.finish();
    assert.equal(parser.contents.get('package-lock.json'), lockA);
    assert.equal(parser.contents.get('packages/app/pnpm-lock.yaml'), lockB);
    assert.equal(parser.contents.get('src/index.js'), srcJs);
    assert.equal(parser.contents.has('yarn.lock'), false);
    assert.equal(parser.skipped.get('yarn.lock'), 'lockfile-budget');
    assert.equal(parser.digests.has('yarn.lock'), true);
    assert.equal(parser.truncated, true);
    assert.equal(parser.truncatedBy, 'lockfile-budget');
    const summary = parser.lockfileBudget.summary();
    assert.equal(summary.status, 'not_checked');
    assert.match(summary.notCheckedNotice, /yarn\.lock/);

    // 2. Buffered parseTar parity
    const parsed = repoSnapshot.parseTar(tar, { maxFileBytes: MIB, maxFiles: 100, maxLockfileBudgetBytes: cap });
    assert.equal(parsed.entries.get('package-lock.json').toString('utf8'), lockA);
    assert.equal(parsed.entries.has('yarn.lock'), false);
    assert.equal(parsed.skipped.get('yarn.lock'), 'lockfile-budget');
    assert.equal(parsed.lockfileBudget.status, 'not_checked');

    // 3. End-to-end fetchPublicRepoSnapshot surfaces honest warning & lockfileBudget summary
    const gz = zlib.gzipSync(tar);
    const snap = await repoSnapshot.fetchPublicRepoSnapshot('acme', 'mono', 'HEAD', {
      maxLockfileBudgetBytes: cap,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(gz.length) : null) },
        body: null,
        arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength),
      }),
    });
    try {
      assert.equal(snap.contents.get('package-lock.json'), lockA);
      assert.equal(snap.contents.get('src/index.js'), srcJs);
      assert.equal(snap.contents.has('yarn.lock'), false);
      assert.equal(snap.skipped.get('yarn.lock'), 'lockfile-budget');
      assert.equal(snap.lockfileBudget.status, 'not_checked');
      assert.match(snap.warning, /yarn\.lock/);
    } finally {
      snap.dispose();
    }
  });
});
