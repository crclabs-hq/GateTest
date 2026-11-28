'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'audit-website-bloat.mjs');

function writeLines(baseDir, relPath, count) {
  const full = path.join(baseDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const body = Array.from({ length: count }, (_, idx) => `// line ${idx + 1}`).join('\n') + '\n';
  fs.writeFileSync(full, body, 'utf8');
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
  });
}

async function loadAuditor() {
  return import(pathToFileURL(SCRIPT).href);
}

describe('M1.4 website de-bloat auditor & downward-only LOC ratchet', () => {
  let tmp;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-web-bloat-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('positive control: flags legacy/experimental/oversized files and never touches legal/, pricing/, or *.css', async () => {
    const { auditWebsiteBloat, renderBloatMarkdown } = await loadAuditor();
    const webDir = path.join(tmp, 'website');

    writeLines(webDir, 'app/admin/legacy/old.tsx', 20);
    writeLines(webDir, 'app/admin/hn-launch/page.tsx', 15);
    writeLines(webDir, 'app/admin/hn-launch/hn-launch.css', 10);
    writeLines(webDir, 'app/legal/terms.tsx', 600);
    writeLines(webDir, 'app/pricing/page.tsx', 550);
    writeLines(webDir, 'app/globals.css', 520);
    writeLines(webDir, 'app/api/health/route.ts', 12);
    writeLines(webDir, 'app/notes.draft.tsx', 8);
    writeLines(webDir, 'components/HeavyWidget.tsx', 510);
    writeLines(webDir, 'node_modules/ignored-pkg/index.js', 900);
    writeLines(webDir, '.next/build-manifest.js', 800);

    const report = auditWebsiteBloat(webDir);
    assert.strictEqual(report.verdict, 'PASSED');
    assert.strictEqual(report.exitCode, 0);
    assert.strictEqual(report.totalFiles, 9);
    assert.strictEqual(report.totalLines, 20 + 15 + 10 + 600 + 550 + 520 + 12 + 8 + 510);
    assert.strictEqual(report.protectedZeroTouchCount, 4);
    assert.strictEqual(report.byDomain['app/admin'].files, 3);
    assert.strictEqual(report.byDomain['app/api'].files, 1);
    assert.strictEqual(report.byDomain.components.files, 1);
    assert.strictEqual(report.byDomain['app/public'].files, 4);

    const candidatePaths = report.subtractionCandidates.map((c) => c.path);
    assert.ok(candidatePaths.includes('app/admin/legacy/old.tsx'), 'legacy admin file must be flagged');
    assert.ok(candidatePaths.includes('app/admin/hn-launch/page.tsx'), 'experimental hn-launch file must be flagged');
    assert.ok(candidatePaths.includes('app/notes.draft.tsx'), 'draft file must be flagged');
    assert.ok(candidatePaths.includes('components/HeavyWidget.tsx'), 'oversized component must be flagged');

    for (const forbidden of [
      'app/legal/terms.tsx',
      'app/pricing/page.tsx',
      'app/globals.css',
      'app/admin/hn-launch/hn-launch.css',
      'app/api/health/route.ts',
    ]) {
      assert.ok(!candidatePaths.includes(forbidden), `${forbidden} must never be listed as a subtraction candidate`);
    }

    const md = renderBloatMarkdown(report);
    assert.match(md, /# Website De-Bloat Audit Report/);
    assert.match(md, /app\/admin\/legacy\/old\.tsx/);
    assert.match(md, /Protected Zero-Touch Files:\*\* 4/);
  });

  it('ratchet control: --max-loc blocks when LOC exceeds budget and passes when within budget', () => {
    const webDir = path.join(tmp, 'website');
    writeLines(webDir, 'app/api/health/route.ts', 30);
    writeLines(webDir, 'app/lib/util.ts', 20);

    const outJson = path.join(tmp, 'artifacts', 'bloat.json');
    const blocked = runCli(['--dir', webDir, '--max-loc', '49', '--json', '--out', outJson]);
    assert.strictEqual(blocked.status, 1, `expected BLOCKED exit 1, got ${blocked.status}: ${blocked.stderr}`);
    const blockedReport = JSON.parse(blocked.stdout);
    assert.strictEqual(blockedReport.verdict, 'BLOCKED');
    assert.strictEqual(blockedReport.totalLines, 50);
    assert.strictEqual(blockedReport.maxLoc, 49);
    assert.ok(fs.existsSync(outJson), '--out JSON artifact must be written');
    assert.strictEqual(JSON.parse(fs.readFileSync(outJson, 'utf8')).verdict, 'BLOCKED');

    const passed = runCli(['--dir', webDir, '--max-loc', '50', '--json']);
    assert.strictEqual(passed.status, 0, `expected PASSED exit 0, got ${passed.status}: ${passed.stderr}`);
    const passedReport = JSON.parse(passed.stdout);
    assert.strictEqual(passedReport.verdict, 'PASSED');
    assert.strictEqual(passedReport.totalLines, 50);
  });

  it('symlinked CLI entrypoint control: runs cleanly when invoked via symlinked dir or symlinked script path', () => {
    const webDir = path.join(tmp, 'website');
    writeLines(webDir, 'app/lib/helper.ts', 25);

    const linkedScript = path.join(tmp, 'audit-website-bloat-link.mjs');
    fs.symlinkSync(SCRIPT, linkedScript);
    const viaScriptLink = spawnSync(process.execPath, [linkedScript, '--dir', webDir, '--max-loc', '25', '--json'], {
      cwd: tmp,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.strictEqual(viaScriptLink.status, 0, `expected exit 0 via symlinked script, got ${viaScriptLink.status}: ${viaScriptLink.stderr}`);
    const parsedScriptLink = JSON.parse(viaScriptLink.stdout);
    assert.strictEqual(parsedScriptLink.verdict, 'PASSED');
    assert.strictEqual(parsedScriptLink.totalLines, 25);

    const dirLink = path.join(tmp, 'scripts-link');
    fs.symlinkSync(path.dirname(SCRIPT), dirLink);
    const viaDirLink = spawnSync(process.execPath, [path.join(dirLink, 'audit-website-bloat.mjs'), '--dir', webDir, '--max-loc', '24', '--json'], {
      cwd: tmp,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.strictEqual(viaDirLink.status, 1, `expected BLOCKED exit 1 via symlinked dir, got ${viaDirLink.status}: ${viaDirLink.stderr}`);
    const parsedDirLink = JSON.parse(viaDirLink.stdout);
    assert.strictEqual(parsedDirLink.verdict, 'BLOCKED');
    assert.strictEqual(parsedDirLink.totalLines, 25);
  });

  it('security & honesty controls: refuses external symlinks into notChecked and returns NOT CHECKED on missing/empty dirs', async () => {
    const { auditWebsiteBloat } = await loadAuditor();
    const webDir = path.join(tmp, 'website');
    const outsideDir = path.join(tmp, 'outside');
    writeLines(webDir, 'app/page.tsx', 10);
    writeLines(outsideDir, 'secret.ts', 50);
    fs.symlinkSync(path.join(outsideDir, 'secret.ts'), path.join(webDir, 'app', 'escape-file.ts'));
    fs.symlinkSync(outsideDir, path.join(webDir, 'app', 'escape-dir'));

    const symReport = auditWebsiteBloat(webDir);
    assert.strictEqual(symReport.verdict, 'PASSED');
    assert.strictEqual(symReport.totalFiles, 1);
    assert.strictEqual(symReport.totalLines, 10);
    const refusedPaths = symReport.notChecked.map((n) => n.path);
    assert.ok(refusedPaths.includes('app/escape-file.ts'), 'external file symlink must be recorded in notChecked');
    assert.ok(refusedPaths.includes('app/escape-dir'), 'external dir symlink must be recorded in notChecked');

    const missingDir = path.join(tmp, 'does-not-exist');
    const missingCli = runCli(['--dir', missingDir, '--json']);
    assert.strictEqual(missingCli.status, 2, 'missing directory must exit 2 (NOT CHECKED)');
    const missingReport = JSON.parse(missingCli.stdout);
    assert.strictEqual(missingReport.verdict, 'NOT CHECKED');
    assert.ok(missingReport.notChecked.length >= 1);

    const emptyDir = path.join(tmp, 'empty-web');
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyCli = runCli(['--dir', emptyDir, '--json']);
    assert.strictEqual(emptyCli.status, 2, 'empty directory must exit 2 (NOT CHECKED)');
    assert.strictEqual(JSON.parse(emptyCli.stdout).verdict, 'NOT CHECKED');
  });

  it('ephemeral CI artifact control: excludes .pw, playwright-report, test-results, and next-env.d.ts', async () => {
    const { auditWebsiteBloat } = await loadAuditor();
    const webDir = path.join(tmp, 'website-ci-artifacts');
    writeLines(webDir, 'app/page.tsx', 12);
    writeLines(webDir, 'next-env.d.ts', 7);
    writeLines(webDir, '.pw/chromium-1223/devtools.html', 41);
    writeLines(webDir, 'playwright-report/index.html', 30);
    writeLines(webDir, 'test-results/summary.md', 15);
    const report = auditWebsiteBloat(webDir, { maxLoc: 12 });
    assert.strictEqual(report.verdict, 'PASSED');
    assert.strictEqual(report.totalFiles, 1);
    assert.strictEqual(report.totalLines, 12);
  });

  it('real-repo smoke control: audits real website/ with zero crashes and zero protected files in subtractionCandidates', async () => {
    const realWebsiteDir = path.join(ROOT, 'website');
    if (!fs.existsSync(realWebsiteDir)) return;
    const { auditWebsiteBloat } = await loadAuditor();
    const report = auditWebsiteBloat(realWebsiteDir);
    assert.strictEqual(report.verdict, 'PASSED');
    assert.ok(report.totalFiles > 0, 'real website/ must contain countable source files');
    assert.ok(report.totalLines > 0, 'real website/ must have > 0 LOC');
    assert.ok(report.protectedZeroTouchCount > 0, 'real website/ must record protected zero-touch files');
    assert.ok(report.largestFiles.length <= 15);

    const leakedProtected = report.subtractionCandidates.filter((c) => {
      const ext = path.extname(c.path).toLowerCase();
      return (
        c.path.startsWith('app/legal/') ||
        c.path.startsWith('app/pricing/') ||
        ext === '.css' ||
        ext === '.scss' ||
        ext === '.sass' ||
        ext === '.less'
      );
    });
    assert.deepStrictEqual(leakedProtected, [], 'zero protected legal/pricing/css files may appear as subtractionCandidates');
  });

  it('downward-only LOC ratchet control: real website/ stays <= WEBSITE_LOC_RATCHET_MAX', async () => {
    const realWebsiteDir = path.join(ROOT, 'website');
    assert.ok(fs.existsSync(realWebsiteDir), 'real website/ directory must exist');
    const { auditWebsiteBloat, WEBSITE_LOC_RATCHET_MAX } = await loadAuditor();
    const report = auditWebsiteBloat(realWebsiteDir, { maxLoc: WEBSITE_LOC_RATCHET_MAX });
    assert.strictEqual(report.verdict, 'PASSED', `website LOC (${report.totalLines}) exceeded downward-only ratchet (${WEBSITE_LOC_RATCHET_MAX})`);
    assert.strictEqual(report.exitCode, 0);
    assert.ok(report.totalLines > 0 && report.totalLines <= WEBSITE_LOC_RATCHET_MAX,
      `real website/ LOC (${report.totalLines}) must stay <= ${WEBSITE_LOC_RATCHET_MAX}`);
  });
});
