'use strict';

/**
 * HostBridge issue operations — Merjax issue helper for reading, creating, and
 * commenting on issues via `/api/v3/repos/:owner/:repo/issues`.
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');
const { DEFAULT_GIT_HOST_URL } = require('./git-host-config');

const USER_AGENT = 'GateTest/1.2.0 (+host-bridge-issues)';
const FETCH_TIMEOUT_MS = 10000;
const MAX_ERROR_DETAIL_LEN = 200;
const MERJAX_HOST_KEY = 'gluecron'; // retired-ok: HostBridge registry key for Merjax

const hasIssueEndpoint = (hostName) => hostName === MERJAX_HOST_KEY;

function assertSegment(name, value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`[HostBridge] Invalid ${name}: expected non-empty string`);
  }
  return value.trim();
}

function assertPositiveInt(name, value) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`[HostBridge] Invalid ${name}: expected positive integer`);
  }
  return n;
}

function issuePathFor(hostName, owner, repo, suffix = '') {
  if (hostName !== MERJAX_HOST_KEY) return null;
  const o = encodeURIComponent(assertSegment('owner', owner));
  const r = encodeURIComponent(assertSegment('repo', repo));
  return `/api/v3/repos/${o}/${r}/issues${suffix}`;
}

function baseUrlFor(bridge) {
  if (bridge && typeof bridge.baseUrl === 'string' && bridge.baseUrl.trim()) {
    return bridge.baseUrl.trim();
  }
  return DEFAULT_GIT_HOST_URL;
}

function joinBaseUrl(baseUrl, urlPath) {
  const parsed = new URL(baseUrl);
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const relPath = urlPath.startsWith('/') ? urlPath : `/${urlPath}`;
  parsed.pathname = `${basePath}${relPath}`;
  parsed.search = '';
  parsed.hash = '';
  return parsed;
}

function resolveTimeoutMs(bridge) {
  const custom = bridge && bridge.options && bridge.options.timeoutMs;
  return Number.isInteger(custom) && custom > 0 ? custom : FETCH_TIMEOUT_MS;
}

function timeoutSignal(timeoutMs) {
  try {
    return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
  } catch {
    return undefined;
  }
}

async function fetchIssueApi(fetchImpl, method, baseUrl, urlPath, token, body, timeoutMs) {
  const url = joinBaseUrl(baseUrl, urlPath).toString();
  const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined && body !== null) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetchImpl(url, { method, headers, body: payload, signal: timeoutSignal(timeoutMs) });
  if (!res || typeof res !== 'object') {
    return { statusCode: null, headers: {}, data: null };
  }
  let data = null;
  if (typeof res.json === 'function') {
    try { data = await res.json(); } catch { data = null; }
  }
  return { statusCode: typeof res.status === 'number' ? res.status : null, headers: res.headers || {}, data };
}

function singleAttemptHttpRequest(method, baseUrl, urlPath, token, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = joinBaseUrl(baseUrl, urlPath);
    const handler = parsed.protocol === 'http:' ? http : https;
    const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    let payload = null;
    if (body !== undefined && body !== null) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = handler.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
      path: parsed.pathname + parsed.search,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = raw;
        try { data = raw ? JSON.parse(raw) : null; } catch { /* non-JSON body */ }
        resolve({ statusCode: res.statusCode, headers: res.headers || {}, data });
      });
    });
    req.on('error', (err) => reject(new Error(`[HostBridge] Merjax issue request failed: ${err.message}`)));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error(`[HostBridge] Merjax issue request timed out after ${timeoutMs}ms`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function requestIssueApi(bridge, method, urlPath, body) {
  if (!bridge || !hasIssueEndpoint(bridge.hostName)) {
    throw new Error(`[HostBridge] Bridge "${bridge && bridge.hostName}" does not support issue API requests`);
  }
  const timeoutMs = resolveTimeoutMs(bridge);
  const fetchImpl = bridge.options && typeof bridge.options.fetchImpl === 'function' ? bridge.options.fetchImpl : null;
  if (fetchImpl) return fetchIssueApi(fetchImpl, method, baseUrlFor(bridge), urlPath, bridge.token, body, timeoutMs);
  if (bridge.options && bridge.options.noRetry) {
    return singleAttemptHttpRequest(method, baseUrlFor(bridge), urlPath, bridge.token, body, timeoutMs);
  }
  if (typeof bridge._api === 'function') return bridge._api(method, urlPath, body);
  throw new Error(`[HostBridge] Bridge "${bridge.hostName}" cannot perform issue API requests`);
}

function formatErrorDetail(data) {
  if (data && typeof data === 'object' && typeof data.message === 'string' && data.message.trim()) {
    return data.message.trim().slice(0, MAX_ERROR_DETAIL_LEN);
  }
  if (data === null || data === undefined) return 'no response body';
  try {
    const serialized = typeof data === 'string' ? data : JSON.stringify(data);
    return String(serialized || 'no response body').slice(0, MAX_ERROR_DETAIL_LEN);
  } catch {
    return '[unserializable response]';
  }
}

function buildStatusError(hostName, operation, res) {
  const statusCode = res && typeof res.statusCode === 'number' ? res.statusCode : null;
  const detail = formatErrorDetail(res && res.data);
  const err = new Error(`[GateTest] ${hostName} ${operation} failed (HTTP ${statusCode ?? 'unknown'}): ${detail}`);
  err.statusCode = statusCode;
  return err;
}

async function getIssueViaBridge(bridge, owner, repo, issueNumber) {
  const num = assertPositiveInt('issueNumber', issueNumber);
  const res = await requestIssueApi(bridge, 'GET', issuePathFor(bridge.hostName, owner, repo, `/${num}`), null);
  if (!res || res.statusCode !== 200) throw buildStatusError(bridge.hostName, 'getIssue', res);
  return res.data;
}

async function createIssueViaBridge(bridge, owner, repo, options = {}) {
  const title = assertSegment('title', options && options.title);
  const body = options && typeof options.body === 'string' ? options.body : '';
  const payload = { title, body };
  if (options && Array.isArray(options.labels) && options.labels.length > 0) payload.labels = options.labels;
  const res = await requestIssueApi(bridge, 'POST', issuePathFor(bridge.hostName, owner, repo, ''), payload);
  if (!res || res.statusCode !== 201) throw buildStatusError(bridge.hostName, 'createIssue', res);
  return res.data;
}

async function addIssueCommentViaBridge(bridge, owner, repo, issueNumber, body) {
  const num = assertPositiveInt('issueNumber', issueNumber);
  const text = assertSegment('body', body);
  const res = await requestIssueApi(bridge, 'POST', issuePathFor(bridge.hostName, owner, repo, `/${num}/comments`), { body: text });
  if (!res || res.statusCode !== 201) throw buildStatusError(bridge.hostName, 'addIssueComment', res);
  return res.data;
}

module.exports = {
  hasIssueEndpoint,
  issuePathFor,
  joinBaseUrl,
  getIssueViaBridge,
  createIssueViaBridge,
  addIssueCommentViaBridge,
};
