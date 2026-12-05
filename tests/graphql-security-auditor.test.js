'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { GRAPHQL_AUDIT_PREDICATE_TYPE, auditGraphqlSecurity, toSarif, renderMarkdown, signGraphqlAuditReport, verifyGraphqlAuditEnvelope } = require('../src/core/graphql-security-auditor');

const CLI = path.resolve(__dirname, '../bin/gatetest-graphql-audit.js');
const tmpDirs = [];
const mkTmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-gql-audit-')); tmpDirs.push(d); return d; };
const writeFile = (root, rel, content) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content, 'utf8'); return p; };
const seedDir = (files) => { const d = mkTmp(); for (const [k, v] of Object.entries(files)) writeFile(d, k, v); return d; };
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15000 });
const genKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const HARDENED_SDL = [
  '"""User profile"""',
  '# type Mutation { ignoredInComment: Boolean }',
  'input CreateUserInput { email: String! password: String! ssn: String }',
  'type User { id: ID! displayName: String! friends(first: Int, after: String): [User!]! }',
  'type Query { me: User @auth }',
  'type Mutation { updateProfile(name: String!): User @auth  requestReset(email: String!): Boolean @public }',
].join('\n');
const HARDENED_CFG = JSON.stringify({ environment: 'production', introspection: false, playground: false, maxDepth: 6, maxComplexity: 200 });

describe('graphql-security-auditor: control pairs for all 5 rules', () => {
  it('hardened SDL + hardened prod graphql-config.json passes cleanly with 0 findings', () => {
    const report = auditGraphqlSecurity({ dir: seedDir({ 'schema.graphql': HARDENED_SDL, 'graphql-config.json': HARDENED_CFG }) });
    assert.equal(report.verdict, 'PASSED');
    assert.deepEqual(report.findings, []);
    assert.equal(report.files.length, 2);
    assert.match(report.digest, /^[0-9a-f]{64}$/);
  });

  it('rule 1 (unauthenticated-mutation): blocks unprotected mutation; quiet on @auth/@public/parent @auth', () => {
    const bad = auditGraphqlSecurity({ dir: seedDir({ 'schema.graphql': 'type Mutation { deleteAccount(id: ID!): Boolean! }\n', 'graphql-config.json': HARDENED_CFG }) });
    assert.equal(bad.verdict, 'BLOCKED');
    assert.deepEqual(bad.findings.map((f) => f.ruleId), ['api-health:graphql-unauthenticated-mutation']);
    const safe = auditGraphqlSecurity({ dir: seedDir({ 'schema.graphql': 'type Mutation @requireAuth { deleteAccount(id: ID!): Boolean! }\n', 'graphql-config.json': HARDENED_CFG }) });
    assert.equal(safe.verdict, 'PASSED');
  });

  it('rule 2 (sensitive-field-exposure): blocks output passwordHash/ssn; quiet on input types', () => {
    const report = auditGraphqlSecurity({ dir: seedDir({ 'schema.gql': 'type Account { id: ID! passwordHash: String! ssn: String }\n', 'graphql-config.json': HARDENED_CFG }) });
    assert.equal(report.verdict, 'BLOCKED');
    assert.equal(report.findings.filter((f) => f.ruleId === 'api-health:graphql-sensitive-field-exposure').length, 2);
  });

  it('rule 3 (unbounded-cyclic-list): blocks self and mutual cycles without bounds; quiet with pagination or @cost', () => {
    const sdl = 'type User { id: ID! friends: [User!]! }\ntype Author { id: ID! posts: [Post!]! }\ntype Post { id: ID! author: Author! }\n';
    const bad = auditGraphqlSecurity({ dir: seedDir({ 'schema.graphql': sdl, 'graphql-config.json': HARDENED_CFG }) });
    assert.equal(bad.verdict, 'BLOCKED');
    assert.equal(bad.findings.filter((f) => f.ruleId === 'api-health:graphql-unbounded-cyclic-list').length, 2);
    const bounded = auditGraphqlSecurity({ dir: seedDir({ 'schema.graphql': 'type User { id: ID! friends: [User!]! @cost(value: 5) }\n', 'graphql-config.json': HARDENED_CFG }) });
    assert.equal(bounded.verdict, 'PASSED');
  });

  it('rule 4 (prod-introspection-or-playground): blocks prod introspection/playground; quiet in development', () => {
    const bad = auditGraphqlSecurity({ dir: seedDir({ 'graphql-config.json': JSON.stringify({ environment: 'production', introspection: true, playground: true, maxDepth: 6, maxComplexity: 150 }) }) });
    assert.equal(bad.verdict, 'BLOCKED');
    assert.deepEqual(bad.findings.map((f) => f.ruleId), ['api-health:graphql-prod-introspection-or-playground']);
    const dev = auditGraphqlSecurity({ dir: seedDir({ 'graphql.config.json': JSON.stringify({ environment: 'development', introspection: true, maxDepth: 8, maxComplexity: 150 }) }) });
    assert.equal(dev.verdict, 'PASSED');
  });

  it('rule 5 (missing-depth-or-complexity-limit): ADVISORY when limits missing, maxDepth > 12, or Query lacks @cost', () => {
    const r1 = auditGraphqlSecurity({ dir: seedDir({ 'graphql-config.json': JSON.stringify({ environment: 'production', introspection: false, maxDepth: 20 }) }) });
    assert.equal(r1.verdict, 'ADVISORY');
    assert.deepEqual(r1.findings.map((f) => f.ruleId), ['api-health:graphql-missing-depth-or-complexity-limit']);
    const r2 = auditGraphqlSecurity({ dir: seedDir({ 'schema.graphql': 'type Query { ping: String }\n' }) });
    assert.equal(r2.verdict, 'ADVISORY');
    assert.deepEqual(r2.findings.map((f) => f.ruleId), ['api-health:graphql-missing-depth-or-complexity-limit']);
  });
});

describe('graphql-security-auditor: honesty, SARIF 2.1.0, Ed25519 DSSE & CLI', () => {
  it('returns NOT CHECKED for empty dir, missing dir, and symlinked schema', () => {
    const empty = mkTmp(), symDir = mkTmp();
    assert.equal(auditGraphqlSecurity({ dir: empty }).verdict, 'NOT CHECKED');
    assert.equal(auditGraphqlSecurity({ dir: path.join(empty, 'absent') }).verdict, 'NOT CHECKED');
    fs.symlinkSync(writeFile(symDir, 'outside.txt', HARDENED_SDL), path.join(symDir, 'schema.graphql'));
    const symRep = auditGraphqlSecurity({ dir: symDir });
    assert.equal(symRep.verdict, 'NOT CHECKED');
    assert.equal(symRep.notChecked[0].code, 'SYMLINK_REJECTED');
  });

  it('emits SARIF 2.1.0, Markdown, and Ed25519 DSSE sign/verify + tamper rejection', () => {
    const report = auditGraphqlSecurity({ dir: seedDir({ 'schema.graphql': HARDENED_SDL, 'graphql-config.json': HARDENED_CFG }) });
    const { publicKey, privateKey } = genKeypair();
    assert.equal(toSarif(report).version, '2.1.0');
    assert.equal(toSarif(report).runs[0].tool.driver.rules.length, 5);
    assert.match(renderMarkdown(report), /Verdict.*`PASSED`/);
    const env = signGraphqlAuditReport(report, privateKey), ok = verifyGraphqlAuditEnvelope(env, publicKey);
    assert.equal(ok.ok, true);
    assert.equal(ok.verdict, 'PASSED');
    assert.equal(ok.statement.predicateType, GRAPHQL_AUDIT_PREDICATE_TYPE);
    assert.equal(verifyGraphqlAuditEnvelope({ ...env, payload: Buffer.from('{"tampered":1}').toString('base64') }, publicKey).ok, false);
    assert.equal(verifyGraphqlAuditEnvelope(env, genKeypair().publicKey).ok, false);
  });

  it('CLI exits 0 (PASSED/ADVISORY/verified), 1 (BLOCKED/tampered), 2 (NOT CHECKED/symlink/invalid args)', () => {
    const dir = mkTmp(), outDir = mkTmp(), { publicKey, privateKey } = genKeypair();
    const privPath = writeFile(outDir, 'priv.pem', privateKey), pubPath = writeFile(outDir, 'pub.pem', publicKey);
    const envPath = path.join(outDir, 'audit.dsse.json'), sarifPath = path.join(outDir, 'audit.sarif.json');
    assert.equal(runCli(['--dir', dir]).status, 2);
    assert.equal(runCli(['--unknown']).status, 2);
    const advFile = writeFile(outDir, 'adv.graphql', 'type Query { ping: String }\n'), symFile = path.join(outDir, 'sym.graphql');
    fs.symlinkSync(advFile, symFile);
    assert.equal(runCli(['--file', symFile]).status, 2);
    assert.equal(runCli(['--file', advFile]).status, 0);
    writeFile(dir, 'schema.graphql', HARDENED_SDL);
    writeFile(dir, 'graphql-config.json', HARDENED_CFG);
    const okRun = runCli(['--dir', dir, '--sign-key', privPath, '--out', envPath, '--sarif', sarifPath, '--json']);
    assert.equal(okRun.status, 0);
    assert.equal(JSON.parse(okRun.stdout).verdict, 'PASSED');
    assert.equal(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');
    assert.equal(runCli(['--verify', envPath, '--pubkey', pubPath, '--json']).status, 0);
    const envObj = JSON.parse(fs.readFileSync(envPath, 'utf8'));
    envObj.signatures[0].sig = Buffer.alloc(64, 9).toString('base64');
    fs.writeFileSync(envPath, JSON.stringify(envObj));
    assert.equal(runCli(['--verify', envPath, '--pubkey', pubPath]).status, 1);
    writeFile(dir, 'bad.graphql', 'type Mutation { dropAll: Boolean }\n');
    assert.equal(runCli(['--dir', dir]).status, 1);
  });
});
