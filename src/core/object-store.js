'use strict';

/**
 * S3-compatible object-store client (GT-S.25). SigV4 over node:crypto, no dependency.
 * Config comes from env names (rendered from the vault); unset config is NOT CHECKED.
 * Every outbound host passes the SSRF guard, at literal check and at connect time.
 */

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { literalHostBlockReason, makeGuardedLookup, isMetadataAddress, isInternalMeshAddress } = require('./ssrf-guard');

const ENV = {
  endpoint: 'GATETEST_CACHE_S3_ENDPOINT',
  bucket: 'GATETEST_CACHE_S3_BUCKET',
  region: 'GATETEST_CACHE_S3_REGION',
  accessKeyId: 'GATETEST_CACHE_S3_ACCESS_KEY_ID',
  secretAccessKey: 'GATETEST_CACHE_S3_SECRET_ACCESS_KEY',
};
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10000;

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data, 'utf8').digest();
const encodeSegment = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Read config from env. Returns { ok, config } or { ok:false, status:'NOT CHECKED', missing }. */
function loadObjectStoreConfig(env = process.env) {
  const missing = Object.values(ENV).filter((name) => name !== ENV.region && !String(env[name] || '').trim());
  if (missing.length) {
    return { ok: false, status: 'NOT CHECKED', code: 'OBJECT_STORE_NOT_CONFIGURED', reason: `Object store not configured (missing ${missing.join(', ')}); scan runs uncached`, missing };
  }
  let url;
  try { url = new URL(String(env[ENV.endpoint]).trim()); } catch { url = null; }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    return { ok: false, status: 'NOT CHECKED', code: 'OBJECT_STORE_BAD_ENDPOINT', reason: `${ENV.endpoint} is not a valid http(s) URL`, missing: [] };
  }
  return {
    ok: true,
    config: {
      endpoint: url, bucket: String(env[ENV.bucket]).trim(), region: String(env[ENV.region] || 'us-east-1').trim(),
      accessKeyId: String(env[ENV.accessKeyId]).trim(), secretAccessKey: String(env[ENV.secretAccessKey]),
    },
  };
}

/** AWS Signature V4 for a path-style request; returns the headers to send. */
function signRequest({ method, host, canonicalPath, body, region, accessKeyId, secretAccessKey, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonical = [method, canonicalPath, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(toSign, 'utf8').digest('hex');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

const OBJECT_KEY_CONTROL_RE = /[\x00-\x1f\x7f\\]/;

function invalidObjectKeyReason(objectKey) {
  if (typeof objectKey !== 'string' || objectKey.length === 0) return 'objectKey must be a non-empty string';
  if (OBJECT_KEY_CONTROL_RE.test(objectKey)) return 'objectKey contains forbidden backslash or control characters';
  if (objectKey.startsWith('/') || objectKey.endsWith('/')) return 'objectKey must not start or end with /';
  const segments = objectKey.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return 'objectKey contains empty or dot path segments';
  return null;
}

function createObjectStore(config, opts = {}) {
  const { endpoint } = config;
  const allow = opts.allowAddresses || [];
  const lookup = makeGuardedLookup({ allowAddresses: allow, lookup: opts.lookup || null });
  const transport = endpoint.protocol === 'https:' ? https : http;
  const basePath = endpoint.pathname.replace(/\/+$/, '');

  function request(method, objectKey, bodyBuf) {
    const keyErr = invalidObjectKeyReason(objectKey);
    if (keyErr) return Promise.resolve({ ok: false, status: 'BLOCKED', code: 'INVALID_OBJECT_KEY', reason: keyErr });
    const bare = endpoint.hostname.replace(/^\[|\]$/g, '');
    const blocked = allow.includes(bare) && !isMetadataAddress(bare) && !isInternalMeshAddress(bare) ? null : literalHostBlockReason(endpoint.hostname);
    if (blocked) return Promise.resolve({ ok: false, status: 'BLOCKED', code: 'SSRF_BLOCKED', reason: blocked });
    const body = bodyBuf || Buffer.alloc(0);
    const canonicalPath = `${basePath}/${encodeSegment(config.bucket)}/${objectKey.split('/').map(encodeSegment).join('/')}`;
    const headers = signRequest({ method, host: endpoint.host, canonicalPath, body, ...config, now: opts.now });
    headers['content-length'] = body.length;
    return new Promise((resolve) => {
      const req = transport.request({
        method, hostname: endpoint.hostname, port: endpoint.port || undefined, path: canonicalPath, headers, lookup, timeout: REQUEST_TIMEOUT_MS,
      }, (res) => {
        const chunks = []; let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_BODY_BYTES) { req.destroy(new Error('response too large')); return; }
          chunks.push(c);
        });
        res.on('end', () => resolve({ ok: true, statusCode: res.statusCode, body: Buffer.concat(chunks) }));
        res.on('error', (e) => resolve({ ok: false, status: 'NOT CHECKED', code: 'OBJECT_STORE_IO', reason: e.message }));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => resolve({ ok: false, status: 'NOT CHECKED', code: e.message === 'resolves-to-private-address' ? 'SSRF_BLOCKED' : 'OBJECT_STORE_IO', reason: e.message }));
      req.end(body);
    });
  }

  return {
    async get(key) {
      const r = await request('GET', key);
      if (!r.ok) return r;
      if (r.statusCode === 404) return { ok: true, found: false };
      if (r.statusCode !== 200) return { ok: false, status: 'NOT CHECKED', code: 'OBJECT_STORE_HTTP', reason: `GET ${r.statusCode}` };
      return { ok: true, found: true, body: r.body };
    },
    async put(key, body) {
      const r = await request('PUT', key, Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'));
      if (!r.ok) return r;
      if (r.statusCode < 200 || r.statusCode >= 300) return { ok: false, status: 'NOT CHECKED', code: 'OBJECT_STORE_HTTP', reason: `PUT ${r.statusCode}` };
      return { ok: true };
    },
    async del(key) {
      const r = await request('DELETE', key);
      if (!r.ok) return r;
      if (r.statusCode === 404) return { ok: true, deleted: false };
      if (r.statusCode < 200 || r.statusCode >= 300) return { ok: false, status: 'NOT CHECKED', code: 'OBJECT_STORE_HTTP', reason: `DELETE ${r.statusCode}` };
      return { ok: true, deleted: true };
    },
  };
}

module.exports = { ENV, loadObjectStoreConfig, signRequest, createObjectStore };
