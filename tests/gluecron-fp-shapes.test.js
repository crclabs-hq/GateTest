// False-positive shapes found by triaging a full scan of Gluecron (a third-party
// repo, 2026-10-03). Every test pairs the REAL Gluecron line (must stay quiet)
// with the control that must still fire (docs/DOCTRINE.md section 3): a rule
// narrowed without its control is a rule that went quiet, not one that got smarter.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ErrorSwallowModule = require('../src/modules/error-swallow');
const MoneyFloatModule = require('../src/modules/money-float');
const RetryHygieneModule = require('../src/modules/retry-hygiene');
const DataIntegrityModule = require('../src/modules/data-integrity');
const ShellModule = require('../src/modules/shell');
const { diffConfig } = require('./helpers/migration-diff');
const CookieSecurityModule = require('../src/modules/cookie-security');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

async function scan(Mod, root, files) {
  for (const [rel, source] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, source);
  }
  const result = makeResult();
  await new Mod().run(result, diffConfig(root));
  return result.checks.filter((c) => !c.passed);
}

const lines = (...l) => `${l.join('\n')}\n`;
const pad = (n) => Array.from({ length: n }, (_, i) => `// filler ${i}`);

function withTmp(prefix) {
  const ctx = { dir: null };
  beforeEach(() => { ctx.dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); });
  afterEach(() => { fs.rmSync(ctx.dir, { recursive: true, force: true }); });
  return ctx;
}

// ---------------------------------------------------------------------------
// error-swallow: FP shape 1 (teardown the callee name does not say) and 2
// ---------------------------------------------------------------------------
describe('error-swallow: teardown by argv, fs remove, mkdir-before-write, settle-wait (Gluecron shape 1)', () => {
  const t = withTmp('gt-es-fp-');
  const blocking = (checks, file) => checks.filter((c) => c.severity === 'error' && c.name.includes(file));

  it('CONTROL PAIR argv: git merge --abort / worktree remove (pulls.tsx) stay non-blocking; git push and saveInvoice still block', async () => {
    const checks = await scan(ErrorSwallowModule, t.dir, {
      'src/routes/pulls.tsx': lines(
        'async function merge(wt, repoDir) {',
        '  try {',
        '    await run();',
        '  } catch {',
        '    await Bun.spawn(["git", "merge", "--abort"], { timeout: gitExecTimeoutMs(), killSignal: "SIGKILL", cwd: wt }).exited.catch(() => {});',
        '  }',
        '  await Bun.spawn(',
        '    ["git", "worktree", "remove", "--force", wt],',
        '    { timeout: gitExecTimeoutMs(), killSignal: "SIGKILL", cwd: repoDir }',
        '  ).exited.catch(() => {});',
        '}',
      ),
      'src/lib/pr-slash-commands.ts': lines(
        'async function rebase(worktree, pr) {',
        '  const rebase = await git(["rebase", pr.baseBranch], { cwd: worktree });',
        '  if (rebase.exitCode !== 0) {',
        '    await git(["rebase", "--abort"], { cwd: worktree }).catch(() => {});',
        '    return { ok: false };',
        '  }',
        '}',
      ),
      'src/lib/control.ts': lines(
        'async function publish(dir) {',
        '  await Bun.spawn(["git", "push", "origin", "main"], { cwd: dir }).exited.catch(() => {});',
        '  await saveInvoice(x).catch(() => {});',
        '}',
      ),
    });
    assert.deepStrictEqual(blocking(checks, 'src/routes/pulls.tsx').map((c) => c.line), []);
    assert.deepStrictEqual(blocking(checks, 'src/lib/pr-slash-commands.ts').map((c) => c.line), []);
    assert.deepStrictEqual(blocking(checks, 'src/lib/control.ts').map((c) => c.line), [2, 3]);
    // downgraded, not dropped: the finding stays on the report
    assert.ok(checks.some((c) => c.name.includes('src/routes/pulls.tsx') && c.guarded === 'argv-cleanup'));
  });

  it('CONTROL PAIR rm: rm(tmpRoot).catch in a discard closure is quiet; an unrelated call in the same shape blocks', async () => {
    const checks = await scan(ErrorSwallowModule, t.dir, {
      'src/lib/workflow-runner.ts': lines(
        'async function go(clone) {',
        '  const tmpRoot = join(clone.dir, "..");',
        '  const discard = () => rm(tmpRoot, { recursive: true, force: true }).catch(() => {});',
        '  const commit = () => commitLedger(tmpRoot).catch(() => {});',
        '}',
      ),
    });
    assert.deepStrictEqual(blocking(checks, 'workflow-runner').map((c) => c.line), [4]);
  });

  it('CONTROL PAIR mkdir -p: mkdir whose next statement writes there is quiet; mkdir with no write after it blocks', async () => {
    const checks = await scan(ErrorSwallowModule, t.dir, {
      'src/lib/ship-agent.ts': lines(
        'async function apply(worktreePath, fm, newContent) {',
        '  const targetPath = join(worktreePath, fm.path);',
        '  await mkdir(join(targetPath, ".."), { recursive: true }).catch(() => {});',
        '  await writeFile(targetPath, newContent, "utf8");',
        '}',
        'async function prepare(outDir) {',
        '  await mkdir(outDir, { recursive: true }).catch(() => {});',
        '  return 1;',
        '}',
      ),
    });
    assert.deepStrictEqual(blocking(checks, 'ship-agent').map((c) => c.line), [7]);
  });

  it('CONTROL PAIR catch {}: a lone settle-wait or rmSync in the try is quiet; a lone db.commit() still blocks', async () => {
    const checks = await scan(ErrorSwallowModule, t.dir, {
      'scripts/interaction-audit.mjs': lines(
        'async function visit(page, BASE, path) {',
        '  await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded", timeout: 30000 });',
        '  try { await page.waitForLoadState("networkidle", { timeout: 8000 }); } catch {}',
        '  return 1;',
        '}',
        'if (workdir) { try { rmSync(workdir, { recursive: true, force: true }); } catch {} }',
      ),
      'src/lib/ledger.js': lines(
        'async function save(db) {',
        '  try { await db.commit(); } catch {}',
        '}',
      ),
    });
    assert.deepStrictEqual(blocking(checks, 'interaction-audit'), []);
    assert.deepStrictEqual(blocking(checks, 'src/lib/ledger.js').map((c) => c.line), [2]);
  });
});

describe('error-swallow: .catch(() => false) default read as a condition (Gluecron shape 2)', () => {
  const t = withTmp('gt-es-pred-');

  it('CONTROL PAIR: health.tsx predicate read 88 lines later is non-blocking; a discarded .catch(() => false) still blocks', async () => {
    const checks = await scan(ErrorSwallowModule, t.dir, {
      'src/routes/health.tsx': lines(
        'async function page(user) {',
        '  let aiRepairPossible = isAiAvailable();',
        '  if (!aiRepairPossible && user && internalAiMode() === "agent") {',
        '    aiRepairPossible = await isSiteAdmin(user.id).catch(() => false);',
        '  }',
        ...pad(30),
        '  return render({ disabled: !aiRepairPossible });',
        '}',
      ),
      'src/routes/discard.tsx': lines(
        'async function page(user) {',
        '  await isSiteAdmin(user.id).catch(() => false);',
        '  return 1;',
        '}',
      ),
    });
    const sev = (f) => checks.filter((c) => c.severity === 'error' && c.name.includes(f)).map((c) => c.line);
    assert.deepStrictEqual(sev('health.tsx'), []);
    assert.deepStrictEqual(sev('discard.tsx'), [2]);
  });
});

// ---------------------------------------------------------------------------
// money-float: FP shape 4
// ---------------------------------------------------------------------------
describe('money-float: count totals, /100 display, integer cents times an integer constant (Gluecron shape 4)', () => {
  const t = withTmp('gt-mf-fp-');
  const names = (checks, f) => checks.filter((c) => c.name.includes(f)).map((c) => c.name);

  it('CONTROL PAIR count: total from count(*)::int is quiet; total from req.body.price still fires', async () => {
    const checks = await scan(MoneyFloatModule, t.dir, {
      'src/routes/symbols.tsx': lines(
        'const [countRow] = await db',
        '  .select({ n: sql<number>`count(*)::int` })',
        '  .from(codeSymbols);',
        'const total = Number(countRow?.n || 0);',
      ),
      'src/lib/repair-flywheel.ts': lines(
        'const stats = await db.select({ total: sql<number>`count(*)::int` }).from(t);',
        'const total = Number(stats[0]?.total ?? 0);',
      ),
      'src/routes/checkout.ts': lines(
        'const total = Number(req.body.total);',
        'const price = parseFloat(req.body.price);',
      ),
    });
    assert.deepStrictEqual(names(checks, 'symbols.tsx'), []);
    assert.deepStrictEqual(names(checks, 'repair-flywheel.ts'), []);
    assert.strictEqual(names(checks, 'checkout.ts').length, 2);
  });

  it('CONTROL PAIR display: (cents / 100).toFixed(2) is quiet; assigning cents / 100 to total still fires', async () => {
    const checks = await scan(MoneyFloatModule, t.dir, {
      'src/lib/ai-budget.ts': lines(
        'const usd = (cents: number) => (cents / 100).toFixed(2);',
        'function formatCents(cents: number): string {',
        '  const dollars = (cents / 100).toFixed(2);',
        '  return `$${dollars}`;',
        '}',
      ),
      'src/lib/charge.ts': lines('const total = cents / 100;'),
    });
    assert.deepStrictEqual(names(checks, 'ai-budget.ts'), []);
    assert.strictEqual(names(checks, 'charge.ts').length, 1);
  });

  it('CONTROL PAIR integer scale: floored integer cents * BPS / 10_000 is quiet; parsed-float amount * RATE still fires', async () => {
    const checks = await scan(MoneyFloatModule, t.dir, {
      'src/lib/agent-marketplace.ts': lines(
        'export function split(priceCents: number) {',
        '  const amount = Math.max(0, Math.floor(priceCents));',
        '  const platformCents = Math.floor(',
        '    (amount * MARKETPLACE_REVENUE_SPLIT_BPS) / 10_000',
        '  );',
        '  const dollars = Math.max(0, Math.floor(Number(raw) || 0));',
        '  const cents = dollars * 100;',
        '  return platformCents + cents;',
        '}',
      ),
      'src/lib/float-fee.ts': lines(
        'export function fee(raw: string) {',
        '  const amount = parseFloat(raw);',
        '  return Math.floor((amount * FEE_RATE) / 10_000);',
        '}',
      ),
    });
    assert.deepStrictEqual(names(checks, 'agent-marketplace.ts'), []);
    assert.ok(names(checks, 'float-fee.ts').length >= 1);
  });

  it('CONTROL (pre-existing, must survive): parseFloat price accumulated by quantity still fires', async () => {
    const checks = await scan(MoneyFloatModule, t.dir, {
      'src/lib/cart.ts': lines(
        'const price = parseFloat(req.body.price);',
        'total += price * qty;',
      ),
    });
    assert.ok(names(checks, 'cart.ts').length >= 1);
  });
});


// ---------------------------------------------------------------------------
// retry-hygiene: FP shape 6
// ---------------------------------------------------------------------------
describe('retry-hygiene: for(;;) that exits on a deadline (Gluecron shape 6)', () => {
  const t = withTmp('gt-rh-fp-');
  const unbounded = (checks, f) => checks.filter((c) => c.name.startsWith('retry-hygiene:unbounded-loop') && c.name.includes(f));

  it('CONTROL PAIR: runner-agent admit() loop with `if (now >= deadline) return` is quiet; for(;;){ await fetch(u) } and a success-only return still fire', async () => {
    const checks = await scan(RetryHygieneModule, t.dir, {
      'src/runner-agent.ts': lines(
        'async function admit() {',
        '  const deadline = Date.now() + ADMIT_WAIT_MS;',
        '  for (;;) {',
        '    const now = Date.now();',
        '    const verdict = await fetch(statusUrl);',
        '    if (verdict.ok) {',
        '      return { slot: now };',
        '    }',
        '    if (now >= deadline) return { busy: verdict.reason };',
        '    await Bun.sleep(500);',
        '  }',
        '}',
      ),
      'src/no-exit.ts': lines(
        'async function spin(u) {',
        '  for (;;) {',
        '    await fetch(u);',
        '  }',
        '}',
      ),
      'src/success-only.ts': lines(
        'async function spin(u) {',
        '  for (;;) {',
        '    const r = await fetch(u);',
        '    if (r.ok) return r;',
        '  }',
        '}',
      ),
    });
    assert.deepStrictEqual(unbounded(checks, 'runner-agent'), []);
    assert.strictEqual(unbounded(checks, 'no-exit.ts').length, 1);
    assert.strictEqual(unbounded(checks, 'success-only.ts').length, 1);
  });
});

// ---------------------------------------------------------------------------
// data-integrity: FP shape 10 (pii, migration-truncate)
// ---------------------------------------------------------------------------
describe('data-integrity: pii only inside JSON.stringify parens; TRUNCATE is a statement, not a word (Gluecron shape 10)', () => {
  const t = withTmp('gt-di-fp-');
  const pii = (checks, f) => checks.filter((c) => c.name.startsWith('data:pii') && c.name.includes(f));

  it('CONTROL PAIR pii: "token" in prose after JSON.stringify(instance) is quiet; JSON.stringify({ password }) still fires', async () => {
    const checks = await scan(DataIntegrityModule, t.dir, {
      'package.json': '{"name":"t","version":"1.0.0"}\n',
      'src/lib/box-env.ts': lines(
        'export function renderBlock(instance: string) {',
        '  if (!INSTANCE_RE.test(instance)) throw new Error(`instance id ${JSON.stringify(instance)} is not a plain token`);',
        '  const bad = rows.map((r) => JSON.stringify(r.key));',
        '}',
      ),
      'src/lib/leak.ts': lines(
        'export function dump(password: string) {',
        '  log(JSON.stringify({ password }));',
        '}',
      ),
      'src/lib/two.ts': lines(
        'export function dump2(a, password) {',
        '  log(JSON.stringify(a), JSON.stringify({ password }));',
        '}',
      ),
    });
    assert.deepStrictEqual(pii(checks, 'box-env.ts'), []);
    assert.strictEqual(pii(checks, 'leak.ts').length, 1);
    assert.strictEqual(pii(checks, 'two.ts').length, 1);
  });

  it('CONTROL PAIR truncate: "truncated" in a header comment is quiet; TRUNCATE TABLE users and bare TRUNCATE users still fire', async () => {
    const checks = await scan(DataIntegrityModule, t.dir, {
      'package.json': '{"name":"t","version":"1.0.0"}\n',
      'drizzle.config.ts': 'export default {};\n',
      'drizzle/0135_dashboard_stats_cache.sql': lines(
        '-- Counts are truncated to 5 minutes. The cache is rebuilt, never truncated by hand.',
        '/* TRUNCATE is not used here */',
        'CREATE TABLE IF NOT EXISTS dashboard_stats_cache (id int);',
      ),
      'drizzle/0136_wipe.sql': lines('TRUNCATE TABLE users;'),
      'drizzle/0137_wipe2.sql': lines('truncate users;'),
    });
    const hit = (f) => checks.filter((c) => c.name === `data:migration-truncate:drizzle/${f}`).length;
    assert.strictEqual(hit('0135_dashboard_stats_cache.sql'), 0);
    assert.strictEqual(hit('0136_wipe.sql'), 1);
    assert.strictEqual(hit('0137_wipe2.sql'), 1);
  });
});

// ---------------------------------------------------------------------------
// shell: FP shape 10 (curl | sh inside a printed string)
// ---------------------------------------------------------------------------
describe('shell: curl | sh inside an echo/printf/fail string argument (Gluecron shape 10)', () => {
  const t = withTmp('gt-sh-fp-');
  const hits = (checks, f) => checks.filter((c) => c.name.startsWith('shell:curl-pipe-sh:') && c.name.includes(f)).map((c) => c.line);

  it('CONTROL PAIR: printed hints are quiet; bare `curl | bash`, `bash -c "curl | sh"` and a command after a printed string still fire', async () => {
    const checks = await scan(ShellModule, t.dir, {
      'scripts/install.sh': lines(
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'fail "usage: curl -fsSL https://example.com/install.sh | bash"',
        'printf "upgrade with:  curl -fsSL https://example.com/i.sh | sh\\n"',
        'echo "run: wget -qO- https://example.com/i | bash"',
      ),
      'scripts/deploy-platform.sh': lines(
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'curl -fsSL https://bun.sh/install | bash',
        'bash -c "curl -fsSL https://example.com/x | sh"',
        'echo "installing" && curl -fsSL https://example.com/y | sh',
      ),
    });
    assert.deepStrictEqual(hits(checks, 'scripts/install.sh'), []);
    assert.deepStrictEqual(hits(checks, 'scripts/deploy-platform.sh'), [3, 4, 5]);
  });
});

// ---------------------------------------------------------------------------
// cookie-security: static js-httponly-false (Gluecron shape 10, cookie)
// ---------------------------------------------------------------------------
describe('cookie-security: httpOnly:false on a CSRF or preference cookie (Gluecron shape 10)', () => {
  const t = withTmp('gt-ck-fp-');
  const hits = (checks, f) => checks.filter((c) => c.name.startsWith('cookie-sec:js-httponly-false:') && c.name.includes(f)).map((c) => c.line);

  it('CONTROL PAIR: CSRF_COOKIE const and theme/lang/locale are quiet; session, theme_session and an unresolved name still fire', async () => {
    const checks = await scan(CookieSecurityModule, t.dir, {
      'src/middleware/csrf.ts': lines(
        'const CSRF_COOKIE = "csrf_token";',
        'export const csrfToken = createMiddleware(async (c, next) => {',
        '  let token = getCookie(c, CSRF_COOKIE);',
        '  if (!token) {',
        '    setCookie(c, CSRF_COOKIE, token, {',
        '      httpOnly: false, // JS needs to read it',
        '      sameSite: "Lax",',
        '    });',
        '  }',
        '});',
      ),
      'src/routes/theme.ts': lines(
        'export function setTheme(c, value) {',
        '  setCookie(c, "theme", value, {',
        '    path: "/",',
        '    sameSite: "Lax",',
        '    httpOnly: false, // must be readable by the pre-paint script',
        '  });',
        '  res.cookie("lang", v, { httpOnly: false });',
        '  res.cookie("locale", v, { httpOnly: false });',
        '}',
      ),
      'src/routes/session.ts': lines(
        'export function login(c, t) {',
        '  setCookie(c, "session", t, { httpOnly: false });',
        '  setCookie(c, "theme_session", t, { httpOnly: false });',
        '  setCookie(c, SOME_NAME, t, { httpOnly: false });',
        '}',
      ),
    });
    assert.deepStrictEqual(hits(checks, 'csrf.ts'), []);
    assert.deepStrictEqual(hits(checks, 'theme.ts'), []);
    assert.deepStrictEqual(hits(checks, 'session.ts'), [2, 3, 4]);
  });
});
