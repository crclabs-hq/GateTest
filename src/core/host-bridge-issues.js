'use strict';

/**
 * HostBridge issue operations — shared helper for reading, creating, and
 * commenting on issues across concrete HostBridge implementations (Merjax
 * `/api/v3/repos/:owner/:repo/issues` and GitHub `/repos/:owner/:repo/issues`).
 */

const { URL } = require('url');

const USER_AGENT = 'GateTest/1.2.0 (+host-bridge-issues)';
const FETCH_TIMEOUT_MS = 10000;
const MERJAX_HOST_KEY = 'gluecron'; // retired-ok: HostBridge registry key for Merjax

const hasIssueEndpoint = (hostName) => hostName === MERJAX_HOST_KEY || hostName === 'github';

function issuePathFor(hostName, owner, repo, suffix = '') {
  const o = encodeURIComponent(owner);
  const r = encodeURIComponent(repo);
  if (hostName === MERJAX_HOST_KEY) return `/api/v3/repos/${o}/${r}/issues${suffix}`;
  if (hostName === 'github') return `/repos/${o}/${r}/issues${suffix}`;
  return null;
}

function baseUrlFor(bridge) {
  if (bridge && typeof bridge.baseUrl === 'string' && bridge.baseUrl) return bridge.baseUrl;
  return bridge && bridge.hostName === 'github' ? 'https://api.github.com' : 'https://merjax.com';
}

function timeoutSignal() {
  try {
    return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined;
  } catch {
    return undefined;
  }
}

async function fetchIssueApi(fetchImpl, method, baseUrl, urlPath, token, body) {
  const url = new URL(urlPath, baseUrl).toString();
  const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined && body !== null) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetchImpl(url, { method, headers, body: payload, signal: timeoutSignal() });
  let data = null;
  if (res && typeof res.json === 'function') {
    try { data = await res.json(); } catch { data = null; }
  }
  return { statusCode: res.status, headers: res.headers || {}, data };
}

function requestIssueApi(bridge, method, urlPath, body) {
  const fetchImpl = bridge && bridge.options && typeof bridge.options.fetchImpl === 'function' ? bridge.options.fetchImpl : null;
  if (fetchImpl) return fetchIssueApi(fetchImpl, method, baseUrlFor(bridge), urlPath, bridge.token, body);
  if (bridge && typeof bridge._api === 'function') return bridge._api(method, urlPath, body);
  throw new Error(`[HostBridge] Bridge "${bridge && bridge.hostName}" cannot perform issue API requests`);
}

function buildStatusError(hostName, operation, res) {
  const detail = res && res.data && res.data.message ? res.data.message : JSON.stringify(res && res.data);
  const err = new Error(`[GateTest] ${hostName} ${operation} failed (HTTP ${res && res.statusCode}): ${detail}`);
  err.statusCode = res && res.statusCode;
  return err;
}

async function getIssueViaBridge(bridge, owner, repo, issueNumber) {
  const res = await requestIssueApi(bridge, 'GET', issuePathFor(bridge.hostName, owner, repo, `/${encodeURIComponent(String(issueNumber))}`), null);
  if (res.statusCode !== 200) throw buildStatusError(bridge.hostName, 'getIssue', res);
  return res.data;
}

async function createIssueViaBridge(bridge, owner, repo, options = {}) {
  const payload = { title: options.title, body: options.body || '' };
  if (Array.isArray(options.labels) && options.labels.length > 0) payload.labels = options.labels;
  const res = await requestIssueApi(bridge, 'POST', issuePathFor(bridge.hostName, owner, repo, ''), payload);
  if (res.statusCode !== 201) throw buildStatusError(bridge.hostName, 'createIssue', res);
  return res.data;
}

async function addIssueCommentViaBridge(bridge, owner, repo, issueNumber, body) {
  const res = await requestIssueApi(bridge, 'POST', issuePathFor(bridge.hostName, owner, repo, `/${encodeURIComponent(String(issueNumber))}/comments`), { body });
  if (res.statusCode !== 201) throw buildStatusError(bridge.hostName, 'addIssueComment', res);
  return res.data;
}

module.exports = { hasIssueEndpoint, issuePathFor, getIssueViaBridge, createIssueViaBridge, addIssueCommentViaBridge };
