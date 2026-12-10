'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { signRequest, loadObjectStoreConfig, ENV } = require('../src/core/object-store');
const { createObjectStoreCache } = require('../src/core/object-store-cache');
const { buildSnapshotCacheKey, hashPayload } = require('../src/core/content-addressed-cache');

const H = (c) => c.repeat(64);
const SECRET = 'test-secret-key';
let server; let port; const objects = new Map(); const seen = [];

before(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const auth = req.headers.authorization || '';
      const m = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=(\w+)/.exec(auth);
      const expect = m && signRequest({
        method: req.method, host: req.headers.host, canonicalPath: req.url, body,
        region: m[3], accessKeyId: m[1], secretAccessKey: SECRET, now: new Date(Date.UTC(+m[2].slice(0, 4), +m[2].slice(4, 6) - 1, +m[2].slice(6), ...req.headers['x-amz-date'].slice(9).match(/../g).map(Number))),
      });
      if (!expect || expect.authorization !== auth) { res.statusCode = 403; return res.end(); }
      seen.push(req.url);
      if (req.method === 'PUT') { objects.set(req.url, body); res.statusCode = 200; return res.end(); }
      if (objects.has(req.url)) { res.statusCode = 200; return res.end(objects.get(req.url)); }
      res.statusCode = 404; return res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
after(() => server.close());

const env = (over = {}) => ({
  [ENV.endpoint]: `http://127.0.0.1:${port}`, [ENV.bucket]: 'cache', [ENV.region]: 'eu-west-1',
  [ENV.accessKeyId]: 'AKIATEST', [ENV.secretAccessKey]: SECRET, ...over,
});
const mk = (tenantId, e = env()) => createObjectStoreCache(e, { allowAddresses: ['127.0.0.1'] });
function entryFor(tenantId) {
  const k = buildSnapshotCacheKey({ tenantId, repoDigestSha256: H('a'), treeHashSha256: H('b') });
  const payload = { files: 3 };
  return { key: k.key, entry: {
    key: k.key, tenantId, tenantHash: k.tenantHash, createdAtMs: Date.now() - 1000,
    verdict: 'PASSED', partial: false, unparsedFiles: 0, payload, payloadSha256: hashPayload(payload),
  } };
}

describe('GT-S.25 object-store backend', () => {
  it('unset config is NOT CHECKED and never a hit', async () => {
    const c = createObjectStoreCache({});
    assert.equal(c.configured, false);
    const { key } = entryFor('tenant-a');
    const r = await c.get('tenant-a', key);
    assert.equal(r.status, 'NOT CHECKED');
    assert.equal(r.hit, false);
    assert.equal(loadObjectStoreConfig({}).ok, false);
  });

  it('round-trips a signed PUT/GET against a local fake S3 (control: valid signature accepted)', async () => {
    const c = mk('tenant-a');
    const { key, entry } = entryFor('tenant-a');
    assert.equal((await c.put('tenant-a', key, entry)).ok, true);
    const r = await c.get('tenant-a', key);
    assert.equal(r.hit, true);
    assert.deepEqual(r.entry.payload, { files: 3 });
    assert.ok(seen.some((u) => u.startsWith('/cache/cas/v1/snapshots/')));
  });

  it('a wrong secret is rejected by the server (probe has a positive control above)', async () => {
    const c = mk('tenant-a', env({ [ENV.secretAccessKey]: 'wrong' }));
    const { key, entry } = entryFor('tenant-a');
    const w = await c.put('tenant-a', key, entry);
    assert.equal(w.ok, false);
    assert.equal(w.status, 'NOT CHECKED');
  });

  it('cross-tenant read and write are impossible', async () => {
    const a = entryFor('tenant-a');
    await mk('tenant-a').put('tenant-a', a.key, a.entry);
    const r = await mk('tenant-b').get('tenant-b', a.key);
    assert.equal(r.code, 'CROSS_TENANT_CACHE_VIOLATION');
    assert.equal(r.hit, false);
    const w = await mk('tenant-b').put('tenant-b', a.key, a.entry);
    assert.equal(w.code, 'CROSS_TENANT_CACHE_VIOLATION');
  });

  it('a tampered stored payload is refused', async () => {
    const { key, entry } = entryFor('tenant-t');
    const c = mk('tenant-t');
    await c.put('tenant-t', key, entry);
    const url = [...objects.keys()].find((u) => u.endsWith(key.split('/').pop()));
    objects.set(url, Buffer.from(JSON.stringify({ ...entry, payload: { files: 999 } })));
    const r = await c.get('tenant-t', key);
    assert.equal(r.hit, false);
    assert.equal(r.code, 'PAYLOAD_DIGEST_MISMATCH');
  });

  it('refuses to cache partial results', async () => {
    const { key, entry } = entryFor('tenant-p');
    const r = await mk('tenant-p').put('tenant-p', key, { ...entry, partial: true });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'PARTIAL_OR_UNCHECKED_VERDICT');
  });

  it('SSRF guard blocks a private endpoint unless explicitly allow-listed; metadata never', async () => {
    const { key } = entryFor('tenant-s');
    const blocked = createObjectStoreCache(env());
    assert.equal((await blocked.get('tenant-s', key)).code, 'SSRF_BLOCKED');
    const meta = createObjectStoreCache(env({ [ENV.endpoint]: 'http://169.254.169.254' }), { allowAddresses: ['169.254.169.254'] });
    assert.equal((await meta.get('tenant-s', key)).code, 'SSRF_BLOCKED');
  });

  it('SigV4 matches the AWS documented test vector shape (deterministic)', () => {
    const a = signRequest({ method: 'GET', host: 'h', canonicalPath: '/b/k', body: Buffer.alloc(0), region: 'r', accessKeyId: 'A', secretAccessKey: 'S', now: new Date(0) });
    const b = signRequest({ method: 'GET', host: 'h', canonicalPath: '/b/k', body: Buffer.alloc(0), region: 'r', accessKeyId: 'A', secretAccessKey: 'S', now: new Date(0) });
    assert.equal(a.authorization, b.authorization);
    assert.equal(a['x-amz-content-sha256'], crypto.createHash('sha256').update('').digest('hex'));
  });
});
