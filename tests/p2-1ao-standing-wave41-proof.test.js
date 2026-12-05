'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_LEDGER_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1ao-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1ao-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');

const { auditGraphqlSecurity } = require('../src/core/graphql-security-auditor');
const WebhookPayload = require('../src/modules/webhook-payload');

const normSlug = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
const PROMOTED = ['api-health:graphql-sensitive-field-exposure', 'api-health:graphql-unbounded-cyclic-list'];

async function withTempFiles(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w41-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
    return await fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const scanWebhook = (files) => withTempFiles(files, async (dir) => {
  const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  await new WebhookPayload().run(result, { projectRoot: dir });
  return result.checks.filter((c) => !c.passed);
});

describe('P2.1ao Wave 41 — GraphQL standing promotion & API/webhook real-world FP fixes', () => {
  it('promotes graphql-sensitive-field-exposure and graphql-unbounded-cyclic-list with WLB >= 0.95 and synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(LEDGER_PATH, 'utf8');
    assert.equal(fs.readFileSync(LIB_LEDGER_PATH, 'utf8'), webRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');
    const ledger = JSON.parse(webRaw);
    for (const ruleId of PROMOTED) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e, `${ruleId} missing from ledger`);
      assert.equal(e.standing, 'proven');
      assert.equal(e.controlPair, true);
      assert.ok(e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, `${ruleId} standing bar failed`);
    }
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), pinned 40-hex SHAs, and >= 10 clean negative controls', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, PROMOTED);
    const tpPerRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPerRuleRepo.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `per-repo TP cap exceeded for ${v.rule} @ ${v.repo}`);
        tpPerRuleRepo.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 120);
    assert.ok(proofDoc.negativeControls.cleanRepos >= 12 && proofDoc.negativeControls.falseBlocks === 0);
    assert.equal(proofDoc.negativeControls.cleanRepos, proofDoc.negativeControls.sample.length);
    const repoBySlug = new Map(proofDoc.repositories.map((r) => [normSlug(r.slug), r]));
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `40-hex SHA required for ${r.slug}`);
      assert.ok(!holdoutSet.has(normSlug(r.slug)) && !rwSet.has(normSlug(r.slug)), `repo overlap: ${r.slug}`);
    }
    for (const s of proofDoc.negativeControls.sample) assert.ok(repoBySlug.has(normSlug(s)), `clean negative control not pinned: ${s}`);
  });

  // control-pair: api-health:graphql-sensitive-field-exposure
  it('control pair: flags scalar credential fields on output types (including @public and Order/PaymentOrder); clears @auth, PasswordState, OrderBy/SortOrder/Ordering, @hidden, Auth/Token refreshToken, and directive braces', async () => {
    const bad = await withTempFiles({ 'schema.graphql': 'type User { id: ID! password: String! ssn: String }\ntype PublicUser { id: ID! password: String! @public ssn: String! @public }\ntype Order { cvv: String! ssn: String! }\ntype PaymentOrder { password: String! }\n' }, (dir) => auditGraphqlSecurity({ dir }));
    assert.equal(bad.findings.filter((f) => f.ruleId === 'api-health:graphql-sensitive-field-exposure').length, 7);
    const cleanSdl = [
      'type Person @generate(query: { get: true, password: true }) { id: ID! name: String! }',
      'type User { id: ID! password: PasswordState passwordHash: String! @hidden ssn: String! @auth apiSecret: String! @requireAuth }',
      'type UserFilter { password: StringComparisonOperators }\ntype UserOrderBy { password: String }\ntype SortOrder { password: String }\ntype UserOrdering { password: String }',
      'type OAuthToken { accessToken: String! refreshToken: String! }',
    ].join('\n');
    const safe = await withTempFiles({ 'schema.graphql': cleanSdl, 'prisma/datamodel.graphql': 'type User { password: String! }\n' }, (dir) => auditGraphqlSecurity({ dir }));
    assert.equal(safe.findings.filter((f) => f.ruleId === 'api-health:graphql-sensitive-field-exposure').length, 0);
  });

  // control-pair: api-health:graphql-unbounded-cyclic-list
  it('control pair: flags unbounded cyclic lists; clears take/skip/cursor pagination, Relay *Connection cycles, @hasMany/@manyToMany, and __Type', async () => {
    const bad = await withTempFiles({ 'schema.graphql': 'type User { id: ID! posts: [Post!]! }\ntype Post { id: ID! author: User! }\n' }, (dir) => auditGraphqlSecurity({ dir }));
    assert.equal(bad.findings.filter((f) => f.ruleId === 'api-health:graphql-unbounded-cyclic-list').length, 1);
    const safeSdl = [
      'type User { id: ID! shops(take: Int, skip: Int, cursor: ID): [Shop!] memberships(first: Int, after: String): MembershipsConnection posts: [Post!] @hasMany }',
      'type Shop { id: ID! owner: User! }\ntype MembershipsConnection { edges: [MembershipEdge!]! nodes: [Membership!]! }',
      'type MembershipEdge { node: Membership! }\ntype Membership { user: User! }',
      'type Post { id: ID! author: User! tags: [Tag!] @manyToMany(relationName: "PT") }\ntype Tag { id: ID! posts: [Post!] @manyToMany(relationName: "PT") }',
      'type __Type { fields: [__Field!] }\ntype __Field { type: __Type! }',
    ].join('\n');
    const safe = await withTempFiles({ 'schema.graphql': safeSdl }, (dir) => auditGraphqlSecurity({ dir }));
    assert.equal(safe.findings.filter((f) => f.ruleId === 'api-health:graphql-unbounded-cyclic-list').length, 0);
  });

  it('webhook-payload FP regressions: Svix JSON.stringify, ReadableStream getReader, webhook-file route middleware, commented routes, and console.log pre-verify', async () => {
    const svixOk = await scanWebhook({ 'app/api/webhook/clerk/route.ts': 'export async function POST(req: Request) {\n  const payload = await req.json();\n  const body = JSON.stringify(payload);\n  let evt; try { evt = wh.verify(body, { "svix-signature": req.headers.get("svix-signature") }); } catch { return new Response("bad", { status: 400 }); }\n  return Response.json({ id: evt.data.id });\n}\n' });
    assert.equal(svixOk.length, 0);
    const svixUnverified = await scanWebhook({ 'app/api/webhook/clerk/route.ts': 'export async function POST(req: Request) {\n  const payload = await req.json();\n  const body = JSON.stringify(payload);\n  await save(body);\n  return Response.json({ ok: true });\n}\n' });
    assert.equal(svixUnverified.filter((c) => c.severity === 'error').length, 1);
    const rawHelper = await scanWebhook({ 'lib/webhook-verification.ts': 'export async function getRawBody(req: Request) {\n  const reader = req.body?.getReader();\n  return reader ? reader.read() : null;\n}\n' });
    assert.equal(rawHelper.length, 0);
    const mwAndComment = await scanWebhook({ 'src/routes/webhook.ts': '// router.post("/webhook", (req, res) => { save(req.body.x); });\nrouter.post("/vapi", validateVapiSignature, (req, res) => { save(req.body.call); });\nrouter.post("/retry", checkAdminAuth, (req, res) => { retry(req.body.id); });\n' });
    assert.equal(mwAndComment.filter((c) => c.severity === 'error').length, 0);
    const logBeforeSig = await scanWebhook({ 'src/routes/wh.ts': 'app.post("/webhook", (req, res) => {\n  const payload = req.body;\n  console.log("received", payload);\n  if (!verifySignature(SECRET, JSON.stringify(payload), req.headers["x-signature"])) return res.sendStatus(401);\n  save(payload.id);\n});\n' });
    assert.equal(logBeforeSig.length, 0);
    const rootWebhookRoute = await scanWebhook({ 'routes/webhook.js': "router.post('/verified', validateVapiSignature, (req, res) => { save(req.body.ok); });\nrouter.post('/', (req, res) => {\n  save(req.body.amount);\n  res.sendStatus(200);\n});\n" });
    assert.equal(rootWebhookRoute.filter((c) => c.name === 'webhook-payload:unvalidated:routes/webhook.js:/' && c.severity === 'error').length, 1);
  });
});
