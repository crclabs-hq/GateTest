'use strict';

// Control pairs for the 2026-10-31 precision pass over the account-state,
// lifecycle, access-scope and disclosure rule families. A full scan of an
// owner's platform found these rules almost entirely false positive; every
// idiom below is a SYNTHETIC fixture (no third-party code is copied). Each
// "quiet" idiom has its "fires" twin: the narrowing keeps the real defect.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { scanLifecycle } = require('../src/core/lifecycle-rules');
const { scanAccountState } = require('../src/core/account-state-rules');
const { scanAccessScope } = require('../src/core/access-scope-rules');
const { errorDetailLeak, upstreamErrorLeak, buildDisclosureContext } = require('../src/core/disclosure-rules');

const life = (src, rel) => scanLifecycle(rel, src).map((f) => f.rule);
const acct = (src, rel = 'src/auth/api-key-auth.ts') => scanAccountState(rel, src).map((f) => f.rule);
const scope = (src, rel = 'src/lookup.ts') => scanAccessScope(rel, src).map((f) => f.rule);
const L = (src) => src.split('\n');

describe('job-ignores-account-state: fires on a side effect, not on a name', () => {
  const JOB = 'src/automation/digest.ts';
  it('fires: a tick sends queued work and never reads the owner', () => {
    assert.deepEqual(life([
      'export async function runDigestTick(deps) {',
      '  const pending = await deps.db.select().from(digests).where(eq(digests.status, "queued")).limit(50);',
      '  for (const d of pending) await sendDigest(d);',
      '}',
    ].join('\n'), JOB), ['job-ignores-account-state']);
  });
  it('quiet: a loader, a count, a cache-key builder and an option builder have no side effect', () => {
    assert.deepEqual(life([
      'export async function loadQueuedForProject(db, projectId) {',
      '  return db.select().from(jobs).where(eq(jobs.projectId, projectId));',
      '}',
      'export async function countQueued(db) {',
      '  const rows = await db.select().from(jobs).where(eq(jobs.status, "queued"));',
      '  return rows.length;',
      '}',
      'export function cacheKeyFor(job) {',
      '  return `p:${job.projectId}:${job.scheduledAt}`;',
      '}',
      'export function buildRunOptions(job) {',
      '  return { projectId: job.projectId, retries: 2 };',
      '}',
    ].join('\n'), JOB), []);
  });
  it('quiet: the account-state check itself', () => {
    assert.deepEqual(life([
      'export async function loadAccountBlock(db, userId) {',
      '  const rows = await db.select().from(accountBlocks).where(eq(accountBlocks.userId, userId));',
      '  return rows[0] ?? null;',
      '}',
    ].join('\n'), JOB), []);
  });
  it('quiet: the account-state read is in a same-file helper the job calls', () => {
    assert.deepEqual(life([
      'async function ensureOwnerLive(db, userId) {',
      '  const u = await db.select().from(users).where(eq(users.id, userId));',
      '  return !u[0].suspendedAt;',
      '}',
      'export async function runDigestTick(deps) {',
      '  const pending = await deps.db.select().from(digests).where(eq(digests.status, "queued"));',
      '  for (const d of pending) {',
      '    if (!(await ensureOwnerLive(deps.db, d.userId))) continue;',
      '    await sendDigest(d);',
      '  }',
      '}',
    ].join('\n'), JOB), []);
  });
  it('fires: the same helper exists but the job never calls it', () => {
    assert.deepEqual(life([
      'async function ensureOwnerLive(db, userId) {',
      '  const u = await db.select().from(users).where(eq(users.id, userId));',
      '  return !u[0].suspendedAt;',
      '}',
      'export async function runDigestTick(deps) {',
      '  const pending = await deps.db.select().from(digests).where(eq(digests.status, "queued"));',
      '  for (const d of pending) await sendDigest(d);',
      '}',
    ].join('\n'), JOB), ['job-ignores-account-state']);
  });
});

describe('stop-keeps-claim: fires on a handler that stops, not on a name', () => {
  const handler = (extra = []) => [
    'export const appUndeploy = adminProcedure.mutation(async ({ ctx, input }) => {',
    '  await markProjectStoppedBySlug(ctx.db, input.appName, "admin", new Date());',
    '  await undeployApp(input.appName);',
    ...extra,
    '  return { ok: true };',
    '});',
  ].join('\n');
  const REL = 'src/trpc/procedures/tenant.ts';
  it('fires: the handler stops the app and keeps its port claim', () => {
    assert.deepEqual(life(handler(), REL), ['stop-keeps-claim']);
  });
  it('quiet: the handler releases the claim', () => {
    assert.deepEqual(life(handler(['  await releaseProjectPortsBySlug(ctx.db, input.appName);']), REL), []);
  });
  it('quiet: the primitive that DEFINES stopContainer is not a handler calling it', () => {
    assert.deepEqual(life([
      'export async function stopContainer(name) {',
      '  await run(["docker", "stop", name]);',
      '}',
    ].join('\n'), 'src/docker.ts'), []);
  });
  it('quiet: an adapter factory builds a stopper, it does not stop anything', () => {
    assert.deepEqual(life([
      'export function makeDeps(opts) {',
      '  const stopper = stopAppAdapter(opts);',
      '  return { stopper };',
      '}',
    ].join('\n'), 'src/deps.ts'), []);
  });
  it('quiet: a timer wrapper that clears its interval', () => {
    assert.deepEqual(life([
      'export function close(timer) {',
      '  clearInterval(timer);',
      '  stopProcessLoop();',
      '}',
    ].join('\n'), 'src/loop.ts'), []);
  });
  it('quiet: a client whose own file defines the release, in another method', () => {
    assert.deepEqual(life([
      'export class DeployClient {',
      '  async releasePortClaim(slug) { return this.post("/ports/release", { slug }); }',
      '  async teardown(slug) {',
      '    await this.undeployApp(slug);',
      '  }',
      '}',
    ].join('\n'), 'src/client.ts'), []);
  });
});

describe('key-door-owner-unchecked: a key door, not any userId+expiresAt select', () => {
  const REL = 'src/trpc/procedures/apiKeys.ts';
  const verify = (extra = []) => [
    'export const apiKeys = {',
    '  async verify(db, raw) {',
    '    const key = await findKeyByHash(db, hashKey(raw));',
    '    if (!key || key.revokedAt) return { valid: false };',
    '    if (key.expiresAt && key.expiresAt < new Date()) return { valid: false };',
    ...extra,
    '    return { valid: true, userId: key.userId, scopes: key.scopes };',
    '  },',
    '};',
  ].join('\n');
  it('fires (KEEP): verify returns valid for a key whose owner may be suspended', () => {
    assert.deepEqual(acct(verify(), REL), ['key-door-owner-unchecked']);
  });
  it('quiet: the owner is resolved through a resolver ~60 lines before the return', () => {
    const filler = Array.from({ length: 60 }, (_, i) => `    const step${i} = ${i};`);
    const withResolver = [
      '    const owner = await resolveLiveOwner(db, key.userId);',
      '    if (!owner) return { valid: false };',
      ...filler,
    ];
    assert.deepEqual(acct(verify(withResolver), REL), []);
  });
  it('quiet: the owner check goes through a central account-state read', () => {
    assert.deepEqual(acct(verify(['    if (await loadAccountBlock(db, key.userId)) return { valid: false };']), REL), []);
  });
  it('quiet: domain registrations expiring soon are a report, not a door', () => {
    assert.deepEqual(acct([
      'export async function expiringSoon(db, cutoff) {',
      '  const rows = await db.select({ id: r.id, userId: r.userId, expiresAt: r.expiresAt }).from(domainRegistrations);',
      '  const out = [];',
      '  for (const r of rows) {',
      '    if (r.expiresAt < cutoff) out.push({ userId: r.userId, domain: r.domain });',
      '  }',
      '  return out;',
      '}',
    ].join('\n'), 'src/automation/registration-watch.ts'), []);
  });
  it('quiet: an email-verification token consumed once is not an API-key door', () => {
    assert.deepEqual(acct([
      'export async function verifyEmail(db, token) {',
      '  const row = await findVerification(db, token);',
      '  if (!row || row.expiresAt < new Date()) return { ok: false };',
      '  await markVerified(db, row.userId);',
      '  return { ok: true, userId: row.userId };',
      '}',
    ].join('\n'), 'src/auth/verify-email.ts'), []);
  });
  it('quiet: a tracking token attributes an open, it authenticates nobody', () => {
    assert.deepEqual(acct([
      'export async function recordOpen(db, tok) {',
      '  const row = await findTrackingToken(db, tok);',
      '  if (!row || (row.expiresAt && row.expiresAt < new Date())) return null;',
      '  return { valid: true, userId: row.userId };',
      '}',
    ].join('\n'), 'src/email/tracking.ts'), []);
  });
  it('quiet: a key rotation copies the old key\'s owner into the new key row', () => {
    assert.deepEqual(acct([
      'export async function rotateKey(db, oldKey) {',
      '  if (oldKey.revokedAt || (oldKey.expiresAt && oldKey.expiresAt < new Date())) throw new Error("dead");',
      '  await db.insert(apiKeys).values({ userId: oldKey.userId, hash: newHash() });',
      '}',
    ].join('\n'), 'src/security/api-key-rotation.ts'), []);
  });
});

describe('soft-state-unfiltered: a lookup whose caller decides', () => {
  const lookup = (ret, caller = []) => [
    'async function lookup(db, host) {',
    '  const rows = await db',
    '    .select({ id: projects.id, port: projects.port, status: projects.status })',
    '    .from(projectDomains)',
    '    .innerJoin(projects, eq(projectDomains.projectId, projects.id))',
    '    .where(eq(projectDomains.domain, host))',
    '    .limit(1);',
    `  ${ret}`,
    '}',
    ...caller,
  ].join('\n');
  it('fires (KEEP): the row is returned as-is and nothing anywhere tests its status', () => {
    assert.deepEqual(scope(lookup('return rows[0];')), ['soft-state-unfiltered']);
  });
  it('quiet: the lookup returns the status field explicitly for its caller', () => {
    assert.deepEqual(scope(lookup('return rows[0] ? { id: rows[0].id, port: rows[0].port, status: rows[0].status } : null;')), []);
  });
  it('quiet: a caller in the same file decides on the status', () => {
    assert.deepEqual(scope(lookup('return rows[0];', [
      'async function route(db, host) {',
      '  const hit = await lookup(db, host);',
      '  if (!hit || hit.status === "removed") return null;',
      '  return hit.port;',
      '}',
    ])), []);
  });
});

describe('suspend-keeps-keys: a suspend, not an un-suspend', () => {
  const handler = (value, head = []) => [
    ...head,
    'export const setSuspension = adminProcedure.mutation(async ({ ctx, input }) => {',
    `  await ctx.db.update(users).set({ suspendedAt: ${value} }).where(eq(users.id, input.userId));`,
    '  await ctx.db.delete(sessions).where(eq(sessions.userId, input.userId));',
    '  return { ok: true };',
    '});',
  ].join('\n');
  const REL = 'src/trpc/procedures/admin.ts';
  it('fires (KEEP): suspends and revokes sessions only', () => {
    assert.deepEqual(acct(handler('new Date()'), REL), ['suspend-keeps-keys']);
  });
  it('quiet: the un-suspend path writes null', () => {
    assert.deepEqual(acct(handler('null'), REL), []);
  });
  it('quiet: a boolean flag cleared to false', () => {
    assert.deepEqual(acct(handler('new Date()').replace('suspendedAt: new Date()', 'suspended: false'), REL), []);
  });
  it('quiet: every key door checks a central account-state module', () => {
    assert.deepEqual(acct(handler('new Date()', ['import { isAccountBlocked } from "../auth/account-state";']), REL), []);
  });
});

describe('deny-list-status: a message picker after an allow-list is not a gate', () => {
  const REL = 'src/auth/session.ts';
  it('fires (KEEP): the named shut-off state IS the gate', () => {
    assert.deepEqual(acct('  if (!tenant || tenant.status === "suspended") return null;', REL), ['deny-list-status']);
  });
  it('quiet: the allow-list already refused; the comparison only chooses the wording', () => {
    assert.deepEqual(acct([
      'function denial(tenant) {',
      '  if (!["active", "provisioning"].includes(tenant.status)) {',
      '    return { error: tenant.status === "suspended" ? "Account suspended" : "Account unavailable" };',
      '  }',
      '  return null;',
      '}',
    ].join('\n'), REL), []);
  });
  it('quiet: a positive-state guard precedes the wording', () => {
    assert.deepEqual(acct([
      'function denial(tenant) {',
      '  if (tenant.status !== "active") {',
      '    return tenant.status === "suspended" ? "Account suspended" : "Account unavailable";',
      '  }',
      '}',
    ].join('\n'), REL), []);
  });
  it('fires: an allow-list on a DIFFERENT subject does not excuse the gate', () => {
    assert.deepEqual(acct([
      'function gate(tenant, plan) {',
      '  if (!["pro", "team"].includes(plan.tier)) return null;',
      '  if (tenant.status === "suspended") return null;',
      '}',
    ].join('\n'), REL), ['deny-list-status']);
  });
});

describe('error-detail-leak: raw caught text on a public handler, nothing else', () => {
  const handler = (catchBody, head = []) => L([
    ...head,
    'app.post("/orders", async (c) => {',
    '  try {',
    '    return c.json(await create(c));',
    '  } catch (err) {',
    ...catchBody,
    '  }',
    '});',
  ].join('\n'));
  const leak = (src, rel = 'src/routes/orders.ts') => errorDetailLeak(rel, src).length;
  it('fires (KEEP): raw err.message from a public HTTP handler with no formatter', () => {
    assert.equal(leak(handler(['    return c.json({ error: err.message }, 500);'])), 1);
  });
  it('quiet: a typed domain error guarded by a negated instanceof rethrow', () => {
    assert.equal(leak(handler([
      '    if (!(err instanceof QuotaError)) throw err;',
      '    log.warn("quota", err);',
      '    metrics.inc("quota");',
      '    audit.write("quota");',
      '    return c.json({ error: err.message }, 402);',
    ])), 0);
  });
  it('quiet: a typed domain error guarded by an instanceof ten lines up the same catch', () => {
    assert.equal(leak(handler([
      '    if (err instanceof QuotaError) {',
      '      metrics.inc("a");', '      metrics.inc("b");', '      metrics.inc("c");', '      metrics.inc("d");',
      '      metrics.inc("e");', '      metrics.inc("f");', '      metrics.inc("g");',
      '      return c.json({ error: err.message }, 402);',
      '    }',
      '    throw err;',
    ])), 0);
  });
  it('fires: a typed branch that has CLOSED does not excuse the raw message after it', () => {
    assert.equal(leak(handler([
      '    if (err instanceof QuotaError) {',
      '      metrics.inc("typed");',
      '      return c.json({ error: err.message }, 402);',
      '    }',
      '    metrics.inc("untyped");',
      '    return c.json({ error: err.message }, 500);',
    ])), 1);
  });
  it('fires: the same catch with a bare Error guard is still a leak', () => {
    assert.equal(leak(handler(['    if (err instanceof Error) return c.json({ error: err.message }, 500);'])), 1);
  });
  it('quiet: the message is only compared, the response is a constant', () => {
    assert.equal(leak(handler(['    return c.json({ error: err.message.includes("duplicate") ? "Already exists" : "Request failed" }, 409);'])), 0);
  });
  it('quiet: a loopback-only service answers trusted callers', () => {
    const head = ['serve({ fetch: app.fetch, port: 4100, hostname: "127.0.0.1" });'];
    assert.equal(leak(handler(['    return c.json({ error: err.message }, 500);'], head)), 0);
  });
  it('quiet: an internal service route', () => {
    assert.equal(leak(handler(['    return c.json({ error: err.message }, 500);']), 'src/internal/inbound.ts'), 0);
  });
  it('env-name answer: fires on a public service, quiet on a loopback one', () => {
    const body = ['return c.json({ error: "WORKERS_KV_API_KEY not configured" }, 503);'];
    assert.equal(errorDetailLeak('src/auth.ts', body).length, 1);
    assert.equal(errorDetailLeak('src/auth.ts', ['export default { port: 4101, hostname: "127.0.0.1", fetch };', ...body]).length, 0);
  });
});

describe('upstream-error-leak: typed errors and a scrubbing formatter', () => {
  const trpc = (guard = []) => L([
    'class PlanLimitError extends Error { constructor() { super("Plan limit reached"); } }',
    'export const deploy = procedure.mutation(async () => {',
    '  try {',
    '    await run();',
    '  } catch (err) {',
    ...guard,
    '    throw new TRPCError({ code: "BAD_REQUEST", message: err.message });',
    '  }',
    '});',
  ].join('\n'));
  it('fires (KEEP): a caught error message with no guard and no formatter', () => {
    assert.equal(upstreamErrorLeak('a.ts', trpc()).length, 1);
  });
  it('quiet: a locally defined curated error class, even without a repo-wide context', () => {
    assert.equal(upstreamErrorLeak('a.ts', trpc(['    if (!(err instanceof PlanLimitError)) throw err;'])).length, 0);
  });
  it('quiet: a locally defined curated class chosen for display', () => {
    const src = L([
      'class ParseError extends Error { constructor() { super("The report could not be read"); } }',
      'const reason = err instanceof ParseError ? err.message : "Could not read the report.";',
    ].join('\n'));
    assert.equal(upstreamErrorLeak('a.ts', src).length, 0);
  });
  it('fires: a class that interpolates upstream text is not curated', () => {
    const src = L([
      'class VendorError extends Error { constructor(res) { super(`Vendor said ${res.body}`); } }',
      'const reason = err instanceof VendorError ? err.message : "Could not read the report.";',
    ].join('\n'));
    assert.equal(upstreamErrorLeak('a.ts', src).length, 1);
  });
  it('quiet: a central formatter scrubs INTERNAL errors whether or not a cause is attached', () => {
    const formatter = [{ content: [
      'export const t = initTRPC.create({',
      '  errorFormatter({ shape, error }) {',
      '    if (error.code === "INTERNAL_SERVER_ERROR") return { ...shape, message: "Something went wrong" };',
      '    return shape;',
      '  },',
      '});',
    ].join('\n') }];
    const ctx = buildDisclosureContext(formatter);
    const src = L('throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });');
    assert.equal(upstreamErrorLeak('a.ts', L(['} catch (err) {', ...src].join('\n')), ctx).length, 0);
    assert.equal(upstreamErrorLeak('a.ts', L(['} catch (err) {', 'throw new TRPCError({ code: "BAD_GATEWAY", message: err.message });'].join('\n')), ctx).length, 1);
  });
});
