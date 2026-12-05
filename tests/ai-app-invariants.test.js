'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { RULE_IDS, analyzeAiAppFiles, analyzeAiAppDirectory } = require('../src/core/ai-app-invariants');

// 10-case vulnerable AI-app fixture (2 distinct cases per rule x 5 rules)
const VULNERABLE_FIXTURES = [
  {
    expectedRule: 'ai-app:missing-api-auth',
    relPath: 'app/api/projects/route.ts',
    content: `
      import { prisma } from '@/lib/prisma';
      export async function POST(req: Request) {
        const body = await req.json();
        const created = await prisma.project.create({ data: { title: body.title } });
        return Response.json(created, { status: 201 });
      }
    `,
  },
  {
    expectedRule: 'ai-app:missing-api-auth',
    relPath: 'server/routes/billing.js',
    content: `
      const express = require('express');
      const router = express.Router();
      router.delete('/api/invoices/:id', async (req, res) => {
        // getServerSession() in a comment must not satisfy AST guard
        await supabase.from('invoices').delete().eq('id', req.params.id);
        res.status(204).end();
      });
    `,
  },
  {
    expectedRule: 'ai-app:permissive-rls-migration',
    relPath: 'supabase/migrations/20261101_disable_rls.sql',
    content: 'ALTER TABLE public.billing_accounts DISABLE ROW LEVEL SECURITY;\n',
  },
  {
    expectedRule: 'ai-app:permissive-rls-migration',
    relPath: 'supabase/migrations/20261102_open_policy.sql',
    content: `
      CREATE TABLE public.team_secrets (id uuid PRIMARY KEY, owner_id uuid NOT NULL, payload text NOT NULL);
      CREATE POLICY "allow_all_writes" ON public.workspaces FOR ALL USING (true) WITH CHECK (true);
    `,
  },
  {
    expectedRule: 'ai-app:exposed-service-role-key',
    relPath: 'src/lib/supabase-client.ts',
    content: `
      import { createClient } from '@supabase/supabase-js';
      export const sb = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY!,
      );
    `,
  },
  {
    expectedRule: 'ai-app:exposed-service-role-key',
    relPath: 'src/components/AdminResetButton.tsx',
    content: `
      'use client';
      import { createClient } from '@supabase/supabase-js';
      export function AdminResetButton() {
        const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
        return <button onClick={() => admin.from('users').delete()}>Reset</button>;
      }
    `,
  },
  {
    expectedRule: 'ai-app:client-trusted-user-id',
    relPath: 'app/api/profile/route.ts',
    content: `
      import { auth } from '@/auth';
      import { prisma } from '@/lib/prisma';
      export async function PATCH(req: Request) {
        const session = await auth();
        if (!session?.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
        const body = await req.json();
        await prisma.profile.update({ where: { userId: body.userId }, data: { bio: body.bio } });
        return Response.json({ ok: true });
      }
    `,
  },
  {
    expectedRule: 'ai-app:client-trusted-user-id',
    relPath: 'app/api/notes/route.ts',
    content: `
      export async function DELETE(req: Request) {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
        const { searchParams } = new URL(req.url);
        const owner = searchParams.get('userId');
        await supabase.from('notes').delete().eq('user_id', owner);
        return Response.json({ deleted: true });
      }
    `,
  },
  {
    expectedRule: 'ai-app:unprepared-sql-raw',
    relPath: 'src/lib/reports.ts',
    content: `
      import { prisma } from './prisma';
      export async function findOrgReport(orgSlug: string) {
        return prisma.$queryRawUnsafe(\`SELECT * FROM reports WHERE org_slug = '\${orgSlug}'\`);
      }
    `,
  },
  {
    expectedRule: 'ai-app:unprepared-sql-raw',
    relPath: 'server/db/users.js',
    content: `
      async function searchUser(pool, email) {
        return pool.query(\`SELECT id, email FROM users WHERE email = '\${email}'\`);
      }
      module.exports = { searchUser };
    `,
  },
];

// 10-case hardened negative-control fixture (2 hardened controls per rule)
const HARDENED_FIXTURES = [
  {
    relPath: 'app/api/projects/route.ts',
    content: `
      import { getServerSession } from 'next-auth';
      import { prisma } from '@/lib/prisma';
      export async function POST(req: Request) {
        const session = await getServerSession();
        if (!session?.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
        const body = await req.json();
        const created = await prisma.project.create({ data: { title: body.title, userId: session.user.id } });
        return Response.json(created, { status: 201 });
      }
    `,
  },
  {
    relPath: 'server/routes/billing.js',
    content: `
      const express = require('express');
      const { requireAuth } = require('../middleware/auth');
      const router = express.Router();
      router.delete('/api/invoices/:id', requireAuth, async (req, res) => {
        await supabase.from('invoices').delete().eq('id', req.params.id).eq('user_id', req.user.id);
        res.status(204).end();
      });
    `,
  },
  {
    relPath: 'supabase/migrations/20261101_hardened_rls.sql',
    content: `
      -- Note: never run ALTER TABLE public.orders DISABLE ROW LEVEL SECURITY;
      CREATE TABLE public.orders (id uuid PRIMARY KEY, user_id uuid NOT NULL);
      ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "owner_only" ON public.orders FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
    `,
  },
  {
    relPath: 'supabase/migrations/20261102_public_catalog.sql',
    content: `
      CREATE TABLE public.catalog_items (id uuid PRIMARY KEY, title text);
      ALTER TABLE public.catalog_items ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "public_read" ON public.catalog_items FOR SELECT USING (true);
      INSERT INTO audit_notes(body) VALUES ('DISABLE ROW LEVEL SECURITY; USING (true)');
    `,
  },
  {
    relPath: 'lib/server-admin.ts',
    content: `
      import { createClient } from '@supabase/supabase-js';
      export function getAdminClient() {
        return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
      }
    `,
  },
  {
    relPath: 'src/components/ProfileCard.tsx',
    content: `
      'use client';
      import { createClient } from '@supabase/supabase-js';
      // Never use NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY or SUPABASE_SERVICE_ROLE_KEY in browser code
      export function ProfileCard() {
        const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!);
        return <div data-ready={Boolean(sb)}>Profile</div>;
      }
    `,
  },
  {
    relPath: 'app/api/profile/route.ts',
    content: `
      import { auth } from '@/auth';
      import { prisma } from '@/lib/prisma';
      export async function PATCH(req: Request) {
        const session = await auth();
        if (!session?.user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
        const body = await req.json();
        await prisma.profile.update({ where: { id: body.profileId, userId: session.user.id }, data: { bio: body.bio } });
        return Response.json({ ok: true });
      }
    `,
  },
  {
    relPath: 'app/api/notes/route.ts',
    content: `
      export async function DELETE(req: Request) {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
        const { searchParams } = new URL(req.url);
        const noteId = searchParams.get('id');
        await supabase.from('notes').delete().eq('id', noteId).eq('user_id', user.id);
        return Response.json({ deleted: true });
      }
    `,
  },
  {
    relPath: 'src/lib/reports.ts',
    content: `
      import { prisma } from './prisma';
      // Do not use prisma.$queryRawUnsafe(\`SELECT * FROM reports WHERE id = \${id}\`)
      export async function findOrgReport(orgSlug: string) {
        return prisma.$queryRaw\`SELECT * FROM reports WHERE org_slug = \${orgSlug}\`;
      }
    `,
  },
  {
    relPath: 'server/db/users.js',
    content: `
      async function searchUser(pool, email) {
        return pool.query('SELECT id, email FROM users WHERE email = $1', [email]);
      }
      module.exports = { searchUser };
    `,
  },
];

describe('Core Deterministic AI-App Security Provers (src/core/ai-app-invariants.js)', () => {
  it('catches 10/10 vulnerable cases across all 5 AI-app defect classes (100% catch rate)', () => {
    let caught = 0;
    for (const tc of VULNERABLE_FIXTURES) {
      const res = analyzeAiAppFiles([{ relPath: tc.relPath, content: tc.content }]);
      assert.equal(res.notChecked.length, 0, `${tc.relPath} should parse cleanly: ${JSON.stringify(res.notChecked)}`);
      const matching = res.findings.filter((f) => f.ruleId === tc.expectedRule);
      assert.ok(matching.length >= 1, `Expected ${tc.expectedRule} in ${tc.relPath}, got ${JSON.stringify(res.findings)}`);
      for (const f of matching) {
        assert.equal(f.verdict, 'BLOCKED');
        assert.equal(f.severity, 'error');
        assert.ok(f.line >= 1);
        assert.ok(f.cwe && f.cwe.startsWith('CWE-'));
        assert.ok(f.remediationDiff && f.remediationDiff.length > 10);
      }
      caught += 1;
    }
    assert.equal(caught, 10);
  });

  it('produces 0 false positives across all 10 hardened negative-control fixtures', () => {
    const res = analyzeAiAppFiles(HARDENED_FIXTURES);
    assert.equal(res.notChecked.length, 0, `Unexpected notChecked: ${JSON.stringify(res.notChecked)}`);
    assert.deepEqual(res.findings, [], `Unexpected false positives: ${JSON.stringify(res.findings, null, 2)}`);
    assert.equal(res.summary.verdict, 'PASSED');
    assert.equal(res.summary.totalFindings, 0);
    assert.equal(res.summary.filesScanned, 10);
    for (const id of RULE_IDS) assert.equal(res.summary.byRule[id], 0);
  });

  it('analyzeAiAppDirectory scans a real temp workspace on disk and respects WALK_EXCLUDES', () => {
    const dir = makeTempDir('gt-ai-app-dir-');
    fs.mkdirSync(path.join(dir, 'app', 'api', 'items'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'supabase', 'migrations'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules', 'fake-pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'app', 'api', 'items', 'route.ts'), VULNERABLE_FIXTURES[0].content);
    fs.writeFileSync(path.join(dir, 'supabase', 'migrations', '001_init.sql'), HARDENED_FIXTURES[2].content);
    fs.writeFileSync(path.join(dir, 'node_modules', 'fake-pkg', 'bad.js'), VULNERABLE_FIXTURES[9].content);

    const res = analyzeAiAppDirectory(dir);
    assert.equal(res.summary.filesScanned, 2);
    assert.equal(res.summary.verdict, 'BLOCKED');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].ruleId, 'ai-app:missing-api-auth');
    assert.equal(res.findings[0].file, 'app/api/items/route.ts');
  });

  it('reports NOT CHECKED honestly on unparseable JS files instead of faking a pass', () => {
    const res = analyzeAiAppFiles([{ relPath: 'app/api/broken/route.js', content: 'export async function POST( { broken syntax' }]);
    assert.equal(res.notChecked.length, 1);
    assert.equal(res.summary.verdict, 'NOT CHECKED');
  });
});
