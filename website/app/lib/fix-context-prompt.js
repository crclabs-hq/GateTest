'use strict';

/**
 * Hosted fix-prompt adapter for `fix-context-enricher.js` (GT-S.0).
 * Pure & fail-safe: gathers bounded codebase context (consumers, dependencies,
 * stack hints), redacts credentials via canonical `src/core/redact.js`, strips
 * control chars, and fences untrusted text via `wrapRepoText`.
 */

const { enrichFixContext } = require('./fix-context-enricher');
const { wrapRepoText: defaultWrapRepoText } = require('./fix-path-screening');
const { redactForLog, redactText } = require('../../../src/core/redact');

const MAX_CONTEXT_CHARS = 800;
const MAX_FETCH_TIMEOUT_MS = 2000;
const MAX_FETCH_COUNT = 12;
const MAX_FETCH_BYTES = 64 * 1024;

const emptyContext = () => ({ header: '', summary: '', consumers: [], dependencies: [], stackHints: [] });
const isPackageManifest = (p) => typeof p === 'string' && (p === 'package.json' || p.endsWith('/package.json'));

function isWrappedBlock(text) {
  if (typeof text !== 'string') return false;
  const s = text.trim();
  const m = s.match(/^<untrusted_([a-z0-9_-]+)>\n/);
  if (!m) return false;
  const close = `\n</untrusted_${m[1]}>`;
  return s.endsWith(close) && s.indexOf(close) === s.length - close.length;
}

/** Strip ASCII control chars, collapse whitespace, redact secrets, and bound length. */
function sanitizeContextText(text, maxChars = MAX_CONTEXT_CHARS) {
  if (typeof text !== 'string' || !text) return '';
  const limit = typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars >= 0
    ? Math.floor(maxChars)
    : MAX_CONTEXT_CHARS;
  if (limit === 0) return '';
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2028\u2029]/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  const redacted = redactForLog(redactText(normalized), Math.max(limit * 2, 1600));
  return redacted.replace(/[ ]{2,}/g, ' ').replace(/[ ]*\n[ ]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, limit);
}

/** Per-request caching + in-flight dedupe fetcher (prevents re-fetching package.json per file). */
function createCachedRepoFetcher(initialContents, readFile) {
  const cache = new Map();
  const inFlight = new Map();
  if (initialContents && typeof initialContents === 'object') {
    for (const [k, v] of Object.entries(initialContents)) {
      if (typeof k === 'string' && typeof v === 'string') cache.set(k, v);
    }
  }
  return async function cachedFetch(filePath) {
    if (typeof filePath !== 'string' || !filePath) return null;
    if (cache.has(filePath)) return cache.get(filePath);
    if (typeof readFile !== 'function') return null;
    if (inFlight.has(filePath)) return inFlight.get(filePath);
    const pending = Promise.resolve().then(() => readFile(filePath))
      .then((val) => (typeof val === 'string' ? val : null))
      .catch(() => null)
      .then((res) => { cache.set(filePath, res); inFlight.delete(filePath); return res; });
    inFlight.set(filePath, pending);
    return pending;
  };
}

function createBoundedFetcher(fetchFile, { maxFetches = MAX_FETCH_COUNT, maxBytes = MAX_FETCH_BYTES, timeoutMs = MAX_FETCH_TIMEOUT_MS } = {}) {
  let totalFetches = 0;
  let nonManifestFetches = 0;
  const nonManifestCap = Math.max(0, maxFetches - 1);

  return async function boundedFetch(targetPath) {
    if (typeof targetPath !== 'string' || !targetPath) return null;
    const isManifest = isPackageManifest(targetPath);
    if (totalFetches >= maxFetches || (!isManifest && nonManifestFetches >= nonManifestCap)) return null;
    totalFetches += 1;
    if (!isManifest) nonManifestFetches += 1;

    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => fetchFile(targetPath)),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
      if (typeof result !== 'string' || !result) return null;
      return result.length > maxBytes ? result.slice(0, maxBytes) : result;
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

/** Best-effort async context builder around `enrichFixContext`. Never throws. */
async function buildFixContextBlock({ filePath, fileContent, fileContents, allFiles, fetchFile, wrapRepoText, timeoutMs } = {}) {
  try {
    const content = typeof fileContent === 'string' ? fileContent : fileContents;
    if (typeof filePath !== 'string' || !filePath || typeof content !== 'string' || !Array.isArray(allFiles) || typeof fetchFile !== 'function') {
      return emptyContext();
    }
    if (wrapRepoText !== undefined && typeof wrapRepoText !== 'function') return emptyContext();
    const wrapper = wrapRepoText || defaultWrapRepoText;
    const boundedFetch = createBoundedFetcher(fetchFile, {
      timeoutMs: typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : MAX_FETCH_TIMEOUT_MS,
    });
    const ctx = await enrichFixContext({ filePath, fileContents: content, allFiles, fetchFile: boundedFetch });
    if (!ctx || typeof ctx !== 'object') return emptyContext();

    const consumers = (Array.isArray(ctx.consumers) ? ctx.consumers : []).map((s) => sanitizeContextText(s, 200)).filter(Boolean);
    const dependencies = (Array.isArray(ctx.dependencies) ? ctx.dependencies : []).map((s) => sanitizeContextText(s, 200)).filter(Boolean);
    const stackHints = (Array.isArray(ctx.stackHints) ? ctx.stackHints : []).map((s) => sanitizeContextText(s, 100)).filter(Boolean);
    if (consumers.length === 0 && dependencies.length === 0 && stackHints.length === 0) return emptyContext();

    const summary = sanitizeContextText(ctx.summary, MAX_CONTEXT_CHARS);
    if (!summary) return emptyContext();
    const header = wrapper('fix-context', `FILE CONTEXT:\n${summary}`);
    if (typeof header !== 'string' || !header) return emptyContext();
    return { header, summary, consumers, dependencies, stackHints };
  } catch {
    return emptyContext();
  }
}

/** Combine conventionsHeader and contextBlock without double-wrapping or leaving text unfenced. */
function mergeFixPromptContext(conventionsHeader, contextBlock) {
  const base = typeof conventionsHeader === 'string' ? conventionsHeader.trim() : '';
  const baseWrapped = Boolean(base) && isWrappedBlock(base);
  const formatSection = (s) => (s.startsWith('FILE CONTEXT:') ? s : `FILE CONTEXT:\n${s}`);
  if (!contextBlock) return base;

  if (typeof contextBlock === 'object') {
    if (baseWrapped) {
      let wrapped = typeof contextBlock.header === 'string' && isWrappedBlock(contextBlock.header) ? contextBlock.header.trim() : '';
      if (!wrapped && typeof contextBlock.summary === 'string') {
        const clean = sanitizeContextText(contextBlock.summary, MAX_CONTEXT_CHARS);
        if (clean) wrapped = defaultWrapRepoText('fix-context', formatSection(clean));
      }
      return [base, wrapped].filter(Boolean).join('\n');
    }
    const clean = typeof contextBlock.summary === 'string' ? sanitizeContextText(contextBlock.summary, MAX_CONTEXT_CHARS) : '';
    return clean ? (base ? `${base}\n\n${formatSection(clean)}` : formatSection(clean)) : base;
  }

  if (typeof contextBlock !== 'string') return base;
  const ctxText = contextBlock.trim();
  if (!ctxText) return base;
  const ctxWrapped = isWrappedBlock(ctxText);

  if (baseWrapped && ctxWrapped) return `${base}\n${ctxText}`;
  if (!base && ctxWrapped) return ctxText;
  if (baseWrapped && !ctxWrapped) {
    const clean = sanitizeContextText(ctxText, MAX_CONTEXT_CHARS);
    return clean ? `${base}\n${defaultWrapRepoText('fix-context', formatSection(clean))}` : base;
  }
  if (!baseWrapped && ctxWrapped) return `${defaultWrapRepoText('repo-conventions', base)}\n${ctxText}`;
  const clean = sanitizeContextText(ctxText, MAX_CONTEXT_CHARS);
  return clean ? (base ? `${base}\n\n${formatSection(clean)}` : formatSection(clean)) : base;
}

module.exports = {
  MAX_CONTEXT_CHARS,
  MAX_FETCH_TIMEOUT_MS,
  MAX_FETCH_COUNT,
  MAX_FETCH_BYTES,
  sanitizeContextText,
  createCachedRepoFetcher,
  buildFixContextBlock,
  mergeFixPromptContext,
};
