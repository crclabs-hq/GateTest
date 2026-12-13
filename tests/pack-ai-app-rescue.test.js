'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PACK_DIR = path.join(REPO_ROOT, 'packs', 'ai-app-rescue');
const AUDIT_BIN = path.join(REPO_ROOT, 'scripts', 'lib', 'first-party-audit-cli.js');

const { validatePackDirectory, validateAllPacks } = require('../packs/_sdk/pack-contract');
const { validateSarifReport } = require('../src/core/pack-context');
const { generateAttestationKeypair, verifyMergeAttestation } = require('../src/core/merge-attestation');

// The CFG taint check parses .ts/.tsx with the TypeScript compiler (an optional peer). Without it the check does not run on
// those files and the pack answers NOT CHECKED (pinned by the stubbed control pair at the end), never PASSED, so the
// end-to-end gates expect the full-coverage verdict only where the compiler resolves.
const TS_AVAILABLE = (() => { try { require.resolve('typescript'); return true; } catch { return false; } })();

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ai-app-rescue-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFixtures(rootDir, fixtures) {
  for (const tc of fixtures) {
    const full = path.join(rootDir, tc.relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `${tc.content.trim()}\n`, 'utf8');
  }
}

// 10-case vulnerable Next.js / Express / Supabase / Firebase / Prisma fixture (2 per rule x 5 classes)
const VULNERABLE_FIXTURES = [
  {
    expectedRule: 'missing-api-auth', relPath: 'app/api/projects/route.ts',
    content: "import { prisma } from '@/lib/prisma';\nexport async function POST(req: Request) {\n"
      + '  const body = await req.json();\n'
      + '  const created = await prisma.project.create({ data: { title: body.title } });\n'
      + '  return Response.json(created, { status: 201 });\n}',
  },
  {
    expectedRule: 'missing-api-auth', relPath: 'server/routes/billing.js',
    content: "const express = require('express');\nconst router = express.Router();\n"
      + "router.delete('/api/invoices/:id', async (req, res) => {\n"
      + '  // getServerSession() in comment must not count as an auth guard\n'
      + "  await supabase.from('invoices').delete().eq('id', req.params.id);\n  res.status(204).end();\n});",
  },
  {
    expectedRule: 'permissive-rls-migration', relPath: 'supabase/migrations/20261101_disable_rls.sql',
    content: 'ALTER TABLE public.billing_accounts DISABLE ROW LEVEL SECURITY;',
  },
  {
    expectedRule: 'permissive-rls-migration', relPath: 'supabase/migrations/20261102_open_policy.sql',
    content: 'CREATE TABLE public.team_secrets (id uuid PRIMARY KEY, owner_id uuid NOT NULL, payload text NOT NULL);\n'
      + 'CREATE POLICY "allow_all_writes" ON public.workspaces FOR ALL USING (true) WITH CHECK (true);',
  },
  {
    expectedRule: 'exposed-service-role-key', relPath: 'src/lib/supabase-client.ts',
    content: "import { createClient } from '@supabase/supabase-js';\n"
      + 'export const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY!);',
  },
  {
    expectedRule: 'exposed-service-role-key', relPath: 'src/components/AdminResetButton.tsx',
    content: "'use client';\nimport admin from 'firebase-admin';\nexport function AdminResetButton() {\n"
      + "  return <button onClick={() => admin.firestore().collection('users').doc('1').delete()}>Reset</button>;\n}",
  },
  {
    expectedRule: 'client-trusted-user-id', relPath: 'app/api/profile/route.ts',
    content: "import { auth } from '@/auth';\nimport { prisma } from '@/lib/prisma';\nexport async function PATCH(req: Request) {\n"
      + "  const session = await auth();\n  if (!session?.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });\n"
      + '  const body = await req.json();\n'
      + '  await prisma.profile.update({ where: { userId: body.userId }, data: { bio: body.bio } });\n'
      + '  return Response.json({ ok: true });\n}',
  },
  {
    expectedRule: 'client-trusted-user-id', relPath: 'app/api/notes/route.ts',
    content: 'export async function DELETE(req: Request) {\n  const { data: { user } } = await supabase.auth.getUser();\n'
      + "  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });\n"
      + "  const { searchParams } = new URL(req.url);\n  const owner = searchParams.get('userId');\n"
      + "  await supabase.from('notes').delete().eq('user_id', owner);\n  return Response.json({ deleted: true });\n}",
  },
  {
    expectedRule: 'unprepared-sql-raw', relPath: 'src/lib/reports.ts',
    content: "import { prisma } from './prisma';\nexport async function findOrgReport(orgSlug: string) {\n"
      + '  return prisma.$queryRawUnsafe(`SELECT * FROM reports WHERE org_slug = \'${orgSlug}\'`);\n}',
  },
  {
    expectedRule: 'unprepared-sql-raw', relPath: 'server/db/users.js',
    content: 'async function searchUser(pool, email) {\n'
      + '  return pool.query(`SELECT id, email FROM users WHERE email = \'${email}\'`);\n}\nmodule.exports = { searchUser };',
  },
];

// 10-case hardened negative-control fixture (2 hardened controls per defect class)
const HARDENED_FIXTURES = [
  {
    relPath: 'app/api/projects/route.ts',
    content: "import { getServerSession } from 'next-auth';\nimport { prisma } from '@/lib/prisma';\n"
      + 'export async function POST(req: Request) {\n  const session = await getServerSession();\n'
      + "  if (!session?.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });\n"
      + '  const body = await req.json();\n'
      + '  const created = await prisma.project.create({ data: { title: body.title, userId: session.user.id } });\n'
      + '  return Response.json(created, { status: 201 });\n}',
  },
  {
    relPath: 'server/routes/billing.js',
    content: "const express = require('express');\nconst { requireAuth } = require('../middleware/auth');\n"
      + "const router = express.Router();\nrouter.delete('/api/invoices/:id', requireAuth, async (req, res) => {\n"
      + "  await supabase.from('invoices').delete().eq('id', req.params.id).eq('user_id', req.user.id);\n  res.status(204).end();\n});",
  },
  {
    relPath: 'supabase/migrations/20261101_hardened_rls.sql',
    content: '-- Note: never run ALTER TABLE public.orders DISABLE ROW LEVEL SECURITY;\n'
      + 'CREATE TABLE public.orders (id uuid PRIMARY KEY, user_id uuid NOT NULL);\n'
      + 'ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;\n'
      + 'CREATE POLICY "owner_only" ON public.orders FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);',
  },
  {
    relPath: 'supabase/migrations/20261102_public_catalog.sql',
    content: 'CREATE TABLE public.catalog_items (id uuid PRIMARY KEY, title text);\n'
      + 'ALTER TABLE public.catalog_items ENABLE ROW LEVEL SECURITY;\n'
      + 'CREATE POLICY "public_read" ON public.catalog_items FOR SELECT USING (true);',
  },
  {
    relPath: 'lib/server-admin.ts',
    content: "import { createClient } from '@supabase/supabase-js';\nexport function getAdminClient() {\n"
      + '  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);\n}',
  },
  {
    relPath: 'src/components/ProfileCard.tsx',
    content: "'use client';\nimport { createClient } from '@supabase/supabase-js';\n"
      + '// Never expose NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY in browser code\nexport function ProfileCard() {\n'
      + '  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!);\n'
      + '  return <div data-ready={Boolean(sb)}>Profile</div>;\n}',
  },
  {
    relPath: 'app/api/profile/route.ts',
    content: "import { auth } from '@/auth';\nimport { prisma } from '@/lib/prisma';\nexport async function PATCH(req: Request) {\n"
      + "  const session = await auth();\n  if (!session?.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });\n"
      + '  const body = await req.json();\n'
      + '  await prisma.profile.update({ where: { id: body.profileId, userId: session.user.id }, data: { bio: body.bio } });\n'
      + '  return Response.json({ ok: true });\n}',
  },
  {
    relPath: 'app/api/notes/route.ts',
    content: 'export async function DELETE(req: Request) {\n  const { data: { user } } = await supabase.auth.getUser();\n'
      + "  if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });\n"
      + "  const { searchParams } = new URL(req.url);\n  const noteId = searchParams.get('id');\n"
      + "  await supabase.from('notes').delete().eq('id', noteId).eq('user_id', user.id);\n  return Response.json({ deleted: true });\n}",
  },
  {
    relPath: 'src/lib/reports.ts',
    content: "import { prisma } from './prisma';\nexport async function findOrgReport(orgSlug: string) {\n"
      + '  return prisma.$queryRaw`SELECT * FROM reports WHERE org_slug = ${orgSlug}`;\n}',
  },
  {
    relPath: 'server/db/users.js',
    content: "async function searchUser(pool, email) {\n  return pool.query('SELECT id, email FROM users WHERE email = $1', [email]);\n"
      + '}\nmodule.exports = { searchUser };',
  },
];

describe('packs/ai-app-rescue — Pack Contract & M4.1 Exit Gate', () => {
  it('passes G15 pack-contract validation under 1,000 LOC and passes validateAllPacks', () => {
    const single = validatePackDirectory(PACK_DIR);
    assert.equal(single.ok, true, single.violations.join('\n'));
    assert.equal(single.packId, 'ai-app-rescue');
    assert.ok(single.loc > 0 && single.loc <= 900, `Expected pack LOC in (0, 900], got ${single.loc}`);

    const all = validateAllPacks(REPO_ROOT);
    assert.equal(all.ok, true, all.violations.join('\n'));
    assert.equal(all.coreIsolation.ok, true);
    assert.ok(all.packs.some((p) => p.packId === 'ai-app-rescue'));
  });

  it('M4.1 Exit Gate: catches 10/10 vulnerable cases end-to-end via gatetest-audit with md/html/json/sarif & Ed25519 DSSE attestation', () => {
    withTempDir((tmp) => {
      const vulnDir = path.join(tmp, 'vuln-app');
      const outDir = path.join(tmp, 'out');
      writeFixtures(vulnDir, VULNERABLE_FIXTURES);

      const kp = generateAttestationKeypair();
      const keyPath = path.join(tmp, 'ed25519.pem');
      fs.writeFileSync(keyPath, kp.privateKeyPem, { mode: 0o600 });

      const cli = spawnSync(process.execPath, [
        AUDIT_BIN, vulnDir, '--profile=ai-app-rescue', '--format=md,html,json,sarif',
        `--out-dir=${outDir}`, '--attest', `--key=${keyPath}`, '--repo=client/vibe-app', '--commit=abcdef1234567890',
      ], { encoding: 'utf8' });

      // Phase 1: the pack's own "proven" declaration grants nothing; with no ledger standing
      // every one of the 10 catches is reported as advisory (exit 0), never BLOCKED.
      assert.equal(cli.status, TS_AVAILABLE ? 0 : 2, `Expected exit ${TS_AVAILABLE ? '0 (ADVISORY)' : '2 (NOT CHECKED: no TypeScript compiler)'}, got ${cli.status}\nstdout: ${cli.stdout}\nstderr: ${cli.stderr}`);
      const cliJson = JSON.parse(cli.stdout);
      assert.equal(cliJson.verdict, TS_AVAILABLE ? 'ADVISORY' : 'NOT CHECKED');
      assert.equal(cliJson.summary.blockingCount, 0);
      assert.equal(cliJson.packId, 'ai-app-rescue');
      assert.equal(cliJson.summary.filesScanned, 10);
      assert.notEqual(cliJson.scorecard.grade, 'A', 'ten advisory catches are not an A');
      assert.equal(cliJson.scorecard.dealBlockersCount, 0, 'nothing is a deal blocker without ledger standing');
      assert.ok(cliJson.scorecard.rankedFindings.length >= 10);
      assert.ok(cliJson.scorecard.remediationHours.min > 0);
      assert.ok(cliJson.scorecard.rankedFindings.every((rf) => typeof rf.patchDiff === 'string' && rf.patchDiff.includes('@@')));

      const reportJson = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
      assert.equal(reportJson.verdict, TS_AVAILABLE ? 'ADVISORY' : 'NOT_CHECKED');
      let caught = 0;
      for (const tc of VULNERABLE_FIXTURES) {
        const hit = reportJson.findings.find((f) => f.file === tc.relPath && f.ruleId === tc.expectedRule);
        assert.ok(hit, `Missed vulnerable fixture ${tc.relPath} (${tc.expectedRule})`);
        caught += 1;
      }
      assert.equal(caught, 10);

      assert.doesNotMatch(fs.readFileSync(path.join(outDir, 'report.md'), 'utf8'), /BLOCKED/);
      const html = fs.readFileSync(path.join(outDir, 'report.html'), 'utf8');
      assert.match(html, /<!DOCTYPE html>/i);
      assert.match(html, /Content-Security-Policy/);

      const sarif = JSON.parse(fs.readFileSync(path.join(outDir, 'report.sarif.json'), 'utf8'));
      const sarifCheck = validateSarifReport(sarif);
      assert.equal(sarifCheck.valid, true, sarifCheck.errors.join('; '));
      assert.ok(sarif.runs[0].results.length >= 10);

      const att = JSON.parse(fs.readFileSync(path.join(outDir, 'attestation.dsse.json'), 'utf8'));
      const verified = verifyMergeAttestation(att, kp.publicKeyPem, {
        repo: 'client/vibe-app', commitSha: 'abcdef1234567890', requireVerdict: TS_AVAILABLE ? 'PASSED' : 'NOT_CHECKED',
      });
      assert.equal(verified.ok, true, verified.reason);
      assert.equal(verified.keyId, kp.keyId);
    });
  });

  it('Negative Control: 10-case hardened repo passes with 0 false positives, exit 0, and Grade A', () => {
    withTempDir((tmp) => {
      const cleanDir = path.join(tmp, 'clean-app');
      const outDir = path.join(tmp, 'out');
      writeFixtures(cleanDir, HARDENED_FIXTURES);
      writeFixtures(cleanDir, [{ relPath: 'node_modules/ignored/bad.js', content: VULNERABLE_FIXTURES[9].content }]);

      const cli = spawnSync(process.execPath, [
        AUDIT_BIN, cleanDir, '--profile=ai-app-rescue', '--format=md,html,json,sarif', `--out-dir=${outDir}`,
      ], { encoding: 'utf8' });

      assert.equal(cli.status, TS_AVAILABLE ? 0 : 2, `Expected exit ${TS_AVAILABLE ? '0 (PASSED)' : '2 (NOT CHECKED: no TypeScript compiler)'}, got ${cli.status}\nstdout: ${cli.stdout}\nstderr: ${cli.stderr}`);
      const cliJson = JSON.parse(cli.stdout);
      assert.equal(cliJson.ok, TS_AVAILABLE);
      assert.equal(cliJson.verdict, TS_AVAILABLE ? 'PASSED' : 'NOT CHECKED');
      assert.equal(cliJson.summary.filesScanned, 10);
      assert.equal(cliJson.summary.totalFindings, 0);
      assert.equal(cliJson.summary.blockingCount, 0);
      assert.equal(cliJson.summary.notCheckedCount, TS_AVAILABLE ? 0 : 1);
      assert.equal(cliJson.scorecard.grade, TS_AVAILABLE ? 'A' : 'NOT CHECKED');
      assert.equal(cliJson.scorecard.readyToLaunch, TS_AVAILABLE);
      assert.equal(cliJson.scorecard.dealBlockersCount, 0);
      assert.equal(cliJson.scorecard.remediationHours.max, 0);
    });
  });

  it('catches CFG taint injection and reports NOT CHECKED honestly on unparseable files', () => {
    withTempDir((tmp) => {
      const taintDir = path.join(tmp, 'taint-app');
      writeFixtures(taintDir, [{
        relPath: 'server/run.js',
        content: "const { exec } = require('child_process');\nfunction runDiag(req, res) { exec('ping -c 1 ' + req.query.host); res.end('ok'); }\nmodule.exports = { runDiag };",
      }]);
      const taintCli = spawnSync(process.execPath, [AUDIT_BIN, taintDir, '--profile=ai-app-rescue'], { encoding: 'utf8' });
      assert.equal(taintCli.status, 0);
      const taintOut = JSON.parse(taintCli.stdout);
      assert.equal(taintOut.verdict, 'ADVISORY');
      assert.ok(taintOut.scorecard.byRule['cfg-taint-injection'] >= 1);

      const brokenDir = path.join(tmp, 'broken-app');
      writeFixtures(brokenDir, [{ relPath: 'app/api/broken/route.js', content: 'export async function POST( { broken' }]);
      const brokenCli = spawnSync(process.execPath, [AUDIT_BIN, brokenDir, '--profile=ai-app-rescue'], { encoding: 'utf8' });
      assert.equal(brokenCli.status, 2);
      const brokenOut = JSON.parse(brokenCli.stdout);
      assert.equal(brokenOut.verdict, 'NOT CHECKED');
      assert.equal(brokenOut.scorecard.grade, 'NOT CHECKED');
      assert.equal(brokenOut.scorecard.readyToLaunch, false);
    });
  });

  it('control pair: a missing CFG parser is NOT CHECKED; the same file with a working parser stays PASSED', () => {
    const pack = require('../packs/ai-app-rescue');
    const files = [{ relPath: 'lib/util.ts', ext: '.ts', content: 'export const add = (a: number, b: number) => a + b;\n' }];
    const run = (analyzeJsCfgTaint) => pack.run({
      targetDir: '/x', collectRepoFiles: () => files, loadOptionalCore: (n) => (n === 'ai-app-invariants' ? { analyzeAiAppFiles: () => ({ findings: [], notChecked: [] }) } : null), analyzeJsCfgTaint,
    });
    const missing = run(() => ({ status: 'parser_unavailable', findings: [] }));
    assert.equal(missing.verdict, 'NOT CHECKED');
    assert.ok(missing.notChecked.some((n) => /parser_unavailable/.test(n.reason) && /lib\/util\.ts/.test(n.reason)));
    const ok = run(() => ({ status: 'analyzed', findings: [] }));
    assert.notEqual(ok.verdict, 'NOT CHECKED', JSON.stringify(ok.notChecked));
  });
});
