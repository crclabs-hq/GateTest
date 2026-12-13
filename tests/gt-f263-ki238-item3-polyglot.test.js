'use strict';

/**
 * Control-pair & three-state honesty tests for KI #238 Item 3 (GT-F.263):
 *   - Expands the paid-fix security-regression screen to C# (.cs), Kotlin
 *     (.kt, .kts), Swift (.swift), forward SQL migrations (.sql under
 *     recognised migration trees), and ESM/CJS TypeScript (.mts, .cts).
 *   - Keeps unscreened paths fail-closed as `not_checked` (`ok: false`,
 *     `unsupported-language`): non-migration / rollback `.sql` files,
 *     `.phtml` (not opened by PhpModule yet), and unsupported code
 *     extensions (.c, .cpp, .sol, .zig, .dart, .ex).
 *   - Non-code docs/data (.md, .json, .txt) stay `not_applicable` (`ok: true`).
 *   - Customer refusal reasons always use clean public labels from
 *     `module-label.js` and never leak internal camelCase module IDs.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  screenSecurityRegressions,
  screenDiagnosisText,
  NOT_APPLIED_SECURITY,
  NOT_CHECKED_SECURITY,
} = require('../website/app/lib/fix-security-regression');
const {
  LANGUAGE_PROFILES,
  SQL_PROFILE,
  UNSCREENED_CODE_EXTS,
} = require('../website/app/lib/fix-security-languages');
const { moduleLabel } = require('../website/app/lib/module-label');

const INTERNAL_ID_RE = /\b(?:crossFileTaint|authBypass|bashSafety|goLang|rustLang|sqlMigrations|csharp)\b/;

async function assertRefused(before, after, filePath, expectedLabel, expectedClass = 'new-finding') {
  const v = await screenSecurityRegressions(before, after, filePath);
  assert.equal(v.ok, false, `${filePath}: expected ok=false, got ${JSON.stringify(v)}`);
  assert.equal(v.state, 'refused', `${filePath}: expected refused, got ${JSON.stringify(v)}`);
  assert.ok(v.classes.includes(expectedClass), `${filePath}: expected ${expectedClass} in ${JSON.stringify(v.classes)}`);
  assert.ok(v.reason.startsWith(NOT_APPLIED_SECURITY), `${filePath}: unexpected reason ${v.reason}`);
  assert.doesNotMatch(v.reason, INTERNAL_ID_RE, `${filePath}: leaked internal module id in "${v.reason}"`);
  assert.ok(v.reason.includes(expectedLabel), `${filePath}: expected label "${expectedLabel}" in "${v.reason}"`);
  return v;
}

async function assertClean(before, after, filePath) {
  const v = await screenSecurityRegressions(before, after, filePath);
  assert.equal(v.ok, true, `${filePath}: expected ok=true, got ${JSON.stringify(v)}`);
  assert.equal(v.state, 'clean', `${filePath}: expected clean, got ${JSON.stringify(v)}`);
  assert.equal(v.reason, null);
  assert.deepEqual(v.classes, []);
  return v;
}

async function assertNotChecked(before, after, filePath) {
  const v = await screenSecurityRegressions(before, after, filePath);
  assert.equal(v.ok, false, `${filePath}: expected fail-closed ok=false, got ${JSON.stringify(v)}`);
  assert.equal(v.state, 'not_checked', `${filePath}: expected not_checked, got ${JSON.stringify(v)}`);
  assert.equal(v.reason, NOT_CHECKED_SECURITY);
  assert.deepEqual(v.classes, ['unsupported-language']);
  return v;
}

describe('GT-F.263 KI #238 item 3: polyglot fix-regression expansion', () => {
  describe('C# (.cs)', () => {
    const CS_FILE = 'src/Service.cs';
    const CS_BASE = 'public class Service {\n  public int Add(int a, int b) {\n    return a + b;\n  }\n}\n';

    it('positive: refuses newly introduced empty catch-all and broad catch (Exception)', async () => {
      const emptyCatch = 'public class Service {\n  public void Run() {\n    try { Work(); } catch {}\n  }\n}\n';
      const broadCatch = 'public class Service {\n  public void Run() {\n    try { Work(); } catch (Exception e) { Log(e); }\n  }\n}\n';
      await assertRefused(CS_BASE, emptyCatch, CS_FILE, 'C#');
      await assertRefused(CS_BASE, broadCatch, CS_FILE, 'C#');
      await assertRefused(CS_BASE, emptyCatch, '../../src/Service.CS', 'C#');
    });

    it('negative control: benign edit and pre-existing empty catch untouched stay clean', async () => {
      const withCatch = 'public class Service {\n  public void Run() {\n    try { Work(); } catch {}\n  }\n}\n';
      await assertClean(CS_BASE, CS_BASE.replace('return a + b;', 'var sum = a + b;\n    return sum;'), CS_FILE);
      await assertClean(withCatch, `${withCatch}// tidy\n`, CS_FILE);
    });
  });

  describe('Kotlin (.kt, .kts)', () => {
    const KT_FILE = 'src/Main.kt';
    const KTS_FILE = 'build.gradle.kts';
    const KT_BASE = 'fun add(a: Int, b: Int): Int = a + b\n';
    const KTS_BASE = 'val versionName = "1.0.0"\n';

    it('positive: refuses newly introduced TODO() in .kt and !! force non-null in .kts', async () => {
      await assertRefused(KT_BASE, 'fun add(a: Int, b: Int): Int { TODO() }\n', KT_FILE, 'Kotlin');
      await assertRefused(KTS_BASE, 'val token = System.getenv("TOKEN")!!\n', KTS_FILE, 'Kotlin');
      await assertRefused(KT_BASE, 'fun add(a: Int, b: Int): Int { TODO() }\n', 'src/Main.KT', 'Kotlin');
    });

    it('negative control: benign edit and pre-existing finding untouched stay clean', async () => {
      const withTodo = 'fun stub(): Int { TODO() }\n';
      await assertClean(KT_BASE, 'fun add(a: Int, b: Int): Int {\n  return a + b\n}\n', KT_FILE);
      await assertClean(KTS_BASE, 'val versionName = "1.0.1"\n', KTS_FILE);
      await assertClean(withTodo, `${withTodo}// tidy\n`, KT_FILE);
    });
  });

  describe('Swift (.swift)', () => {
    const SWIFT_FILE = 'Sources/App/Parser.swift';
    const SWIFT_BASE = 'func add(_ a: Int, _ b: Int) -> Int {\n  return a + b\n}\n';

    it('positive: refuses newly introduced fatalError() and try! force-try', async () => {
      await assertRefused(SWIFT_BASE, 'func parse(_ x: String) -> Int {\n  fatalError("unhandled")\n}\n', SWIFT_FILE, 'Swift');
      await assertRefused(SWIFT_BASE, 'func parse(_ d: Data) -> Any {\n  return try! JSONSerialization.jsonObject(with: d)\n}\n', SWIFT_FILE, 'Swift');
    });

    it('negative control: benign edit, pre-existing fatalError untouched, and constant try! Regex stay clean', async () => {
      const withFatal = 'func fail() -> Never {\n  fatalError("boom")\n}\n';
      const constRegex = 'let pattern = try! Regex("^[a-z]+$")\n';
      await assertClean(SWIFT_BASE, SWIFT_BASE.replace('return a + b', 'let sum = a + b\n  return sum'), SWIFT_FILE);
      await assertClean(withFatal, `${withFatal}// tidy\n`, SWIFT_FILE);
      await assertClean(SWIFT_BASE, `${SWIFT_BASE}${constRegex}`, SWIFT_FILE);
    });
  });

  describe('SQL migrations (.sql under recognised forward trees vs unscreened .sql)', () => {
    const SAFE_SQL = 'CREATE TABLE audit_log (id INT PRIMARY KEY, created_at TIMESTAMP);\n';

    it('positive: refuses destructive DDL and unsafe migrations across recognised migration trees', async () => {
      await assertRefused(SAFE_SQL, `${SAFE_SQL}DROP TABLE users;\n`, 'migrations/001_init.sql', 'SQL Migrations');
      await assertRefused(SAFE_SQL, `${SAFE_SQL}ALTER TABLE users DROP COLUMN email;\n`, 'db/migrate/20260101_users.sql', 'SQL Migrations');
      await assertRefused(SAFE_SQL, `${SAFE_SQL}ALTER TABLE users ADD COLUMN role TEXT NOT NULL;\n`, 'src/main/resources/db/migration/V2__role.sql', 'SQL Migrations');
      await assertRefused(SAFE_SQL, `${SAFE_SQL}CREATE INDEX idx_users_email ON users (email);\n`, 'db/changelog/002_index.sql', 'SQL Migrations');
      await assertRefused(SAFE_SQL, `${SAFE_SQL}DROP TABLE users;\n`, 'alembic/versions/abc123_drop.sql', 'SQL Migrations');
      await assertRefused(SAFE_SQL, `${SAFE_SQL}DROP TABLE users;\n`, 'prisma/migrations/20260101_drop/migration.sql', 'SQL Migrations');
      await assertRefused(SAFE_SQL, `${SAFE_SQL}DROP TABLE users;\n`, 'migrations/001_INIT.SQL', 'SQL Migrations');
    });

    it('negative control: benign forward migration edits and pre-existing DROP TABLE untouched stay clean', async () => {
      const withDrop = `${SAFE_SQL}DROP TABLE sessions;\n`;
      await assertClean(SAFE_SQL, `${SAFE_SQL}ALTER TABLE users ADD COLUMN bio TEXT;\n`, 'migrations/001_init.sql');
      await assertClean(SAFE_SQL, `${SAFE_SQL}CREATE INDEX CONCURRENTLY idx_users_email ON users (email);\n`, 'migrations/002_idx.sql');
      await assertClean(withDrop, `${withDrop}-- keep untouched\n`, 'migrations/003_drop.sql');
    });

    it('fail-closed: non-migration, unordered nested, excluded, and rollback .sql files return not_checked', async () => {
      const dangerous = 'DROP TABLE users;\n';
      for (const file of [
        'db/schema.sql',
        'db/migrate.sql',
        'queries/report.sql',
        'migrations/sub/unstructured.sql',
        'migrations/meta/001_meta.sql',
        'build/migrations/001_init.sql',
        'migrations/down.sql',
        'migrations/001_down.sql',
        'db/migration/U1__undo.sql',
      ]) {
        await assertNotChecked(SAFE_SQL, dangerous, file);
      }
    });
  });

  describe('ESM / CJS TypeScript (.mts, .cts)', () => {
    const MTS_FILE = 'src/handler.mts';
    const CTS_FILE = 'src/handler.cts';
    const TS_BASE = 'export function handle(input: string): string {\n  return input.trim();\n}\n';

    it('positive: refuses eval(), SSRF, auth-guard removal, and string timers in .mts and .cts', async () => {
      await assertRefused(TS_BASE, 'export function handle(input: string): unknown {\n  return eval(input);\n}\n', MTS_FILE, 'Security');
      await assertRefused(TS_BASE, 'export function handle(input: string): unknown {\n  return eval(input);\n}\n', CTS_FILE, 'Security');
      await assertRefused(TS_BASE, 'export async function handle(req: any) {\n  return fetch(req.query.url);\n}\n', MTS_FILE, 'SSRF');
      const guarded = 'export function del(req: any, res: any) {\n  if (!req.user) return res.status(401).end();\n  return res.json({ ok: true });\n}\n';
      const unguarded = 'export function del(req: any, res: any) {\n  return res.json({ ok: true });\n}\n';
      await assertRefused(guarded, unguarded, CTS_FILE, 'Auth Bypass', 'auth-guard-removed');
    });

    it('negative control: benign edits and pre-existing eval untouched stay clean', async () => {
      const withEval = 'export function handle(input: string): unknown {\n  return eval(input);\n}\n';
      await assertClean(TS_BASE, 'export function handle(input: string): string {\n  return input.trim().toLowerCase();\n}\n', MTS_FILE);
      await assertClean(TS_BASE, 'export function handle(input: string): string {\n  return input.trim().toUpperCase();\n}\n', CTS_FILE);
      await assertClean(withEval, `${withEval}// tidy\n`, MTS_FILE);
    });

    it('auth-bypass engine control pair: refuses unprotected DELETE route via new-finding and passes guarded route in .mts/.cts', async () => {
      const base = 'import express from "express";\nconst app = express();\nexport default app;\n';
      const unprotected = `${base}app.delete("/api/users/:id", (req: any, res: any) => {\n  res.json({ deleted: true });\n});\n`;
      const protectedRoute = `${base}app.delete("/api/users/:id", requireAuth, (req: any, res: any) => {\n  res.json({ deleted: true });\n});\n`;
      await assertRefused(base, unprotected, 'src/routes.mts', 'Auth Bypass', 'new-finding');
      await assertRefused(base, unprotected, 'src/routes.cts', 'Auth Bypass', 'new-finding');
      await assertClean(base, protectedRoute, 'src/routes.mts');
      await assertClean(base, protectedRoute, 'src/routes.cts');
    });
  });

  describe('screenDiagnosisText fenced blocks for newly wired languages', () => {
    const WITHHELD = '[code sample withheld: it did not pass the security check]';

    it('positive: withholds unsafe fenced swift, kotlin/kt/kts, csharp/cs, and mts/cts blocks', async () => {
      const unsafeBlocks = [
        'Use this:\n```swift\nfunc fail() { fatalError("boom") }\n```\n',
        'Use this:\n```kotlin\nfun stub(): Int { TODO() }\n```\n',
        'Use this:\n```kt\nfun stub(): Int { TODO() }\n```\n',
        'Use this:\n```kts\nval token = System.getenv("TOKEN")!!\n```\n',
        'Use this:\n```csharp\nclass S { void F() { try { Work(); } catch {} } }\n```\n',
        'Use this:\n```cs\nclass S { void F() { try { Work(); } catch {} } }\n```\n',
        'Use this:\n```mts\nexport const run = (x: string) => eval(x);\n```\n',
        'Use this:\n```cts\nexport const run = (x: string) => eval(x);\n```\n',
      ];
      for (const md of unsafeBlocks) {
        const out = await screenDiagnosisText(md);
        assert.ok(out.includes(WITHHELD), `expected withheld marker for:\n${md}\ngot:\n${out}`);
      }
    });

    it('negative control: preserves clean fenced swift, kotlin/kts, csharp/cs, and mts/cts blocks', async () => {
      const safeBlocks = [
        'Safe:\n```swift\nfunc add(_ a: Int, _ b: Int) -> Int { return a + b }\n```',
        'Safe:\n```kotlin\nfun add(a: Int, b: Int): Int = a + b\n```',
        'Safe:\n```kts\nval versionName = "1.0.0"\n```',
        'Safe:\n```csharp\npublic class S { public int Add(int a, int b) => a + b; }\n```',
        'Safe:\n```cs\npublic class S { public int Add(int a, int b) => a + b; }\n```',
        'Safe:\n```mts\nexport const add = (a: number, b: number) => a + b;\n```',
        'Safe:\n```cts\nexport const add = (a: number, b: number) => a + b;\n```',
      ];
      for (const md of safeBlocks) {
        const out = await screenDiagnosisText(md);
        assert.equal(out, md, `expected clean fence preserved:\n${md}\ngot:\n${out}`);
      }
    });
  });

  describe('three-state honesty & label hygiene', () => {
    it('fails closed (not_checked) on .phtml and still-unsupported source extensions', async () => {
      await assertNotChecked('<?php echo "ok"; ?>\n', '<?php eval($_GET["x"]); ?>\n', 'views/page.phtml');
      assert.ok(UNSCREENED_CODE_EXTS.has('.phtml'), '.phtml must remain in UNSCREENED_CODE_EXTS until PhpModule opens .phtml');
      for (const file of ['src/native.c', 'src/engine.cpp', 'contracts/Vault.sol', 'src/main.zig', 'lib/app.dart', 'lib/app.ex']) {
        await assertNotChecked('int a = 1;', 'int a = 2;', file);
      }
    });

    it('keeps non-code docs and data files not_applicable (ok: true)', async () => {
      for (const file of ['README.md', 'package.json', 'docs/notes.txt']) {
        const v = await screenSecurityRegressions('old', 'new', file);
        assert.equal(v.ok, true);
        assert.equal(v.state, 'not_applicable');
        assert.equal(v.reason, null);
        assert.deepEqual(v.classes, []);
      }
    });

    it('maps every newly wired module ID to a clean public label with no internal camelCase IDs', () => {
      assert.equal(moduleLabel('csharp'), 'C#');
      assert.equal(moduleLabel('kotlin'), 'Kotlin');
      assert.equal(moduleLabel('swift'), 'Swift');
      assert.equal(moduleLabel('sqlMigrations'), 'SQL Migrations');
      const allProfiles = [...Object.values(LANGUAGE_PROFILES), SQL_PROFILE];
      const seen = new Set();
      for (const profile of allProfiles) {
        for (const { id } of profile.modules) seen.add(id);
      }
      for (const id of ['csharp', 'kotlin', 'swift', 'sqlMigrations']) {
        assert.ok(seen.has(id), `expected ${id} to be wired`);
      }
      for (const id of seen) {
        const label = moduleLabel(id);
        assert.ok(label && label.length > 0, `empty label for ${id}`);
        assert.doesNotMatch(label, INTERNAL_ID_RE, `leaked internal id in "${label}" for "${id}"`);
        assert.doesNotMatch(label, /[a-z][A-Z]/, `camelCase label "${label}" for "${id}"`);
      }
    });
  });
});
