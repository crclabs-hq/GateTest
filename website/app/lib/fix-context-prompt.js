'use strict';

/**
 * Hosted fix-prompt adapter for `fix-context-enricher.js` (GT-S.0).
 * Pure & fail-safe: gathers bounded codebase context (consumers, dependencies,
 * stack hints), strips ANSI/BiDi/ZW/control chars before canonical secret
 * redaction, validates safe repo paths, and fences untrusted text via `wrapRepoText`.
 */

const { enrichFixContext } = require('./fix-context-enricher');
const { wrapRepoText: defaultWrapRepoText } = require('./fix-path-screening');
const { redactForLog } = require('../../../src/core/redact');

const MAX_CONTEXT_CHARS = 800;
const MAX_FETCH_TIMEOUT_MS = 2000;
const MAX_TIMEOUT_CAP_MS = 30000;
const MAX_FETCH_COUNT = 12;
const MAX_FETCH_BYTES = 64 * 1024;
const MAX_ALL_FILES = 2000;
const MAX_PATH_LEN = 500;
const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_TOTAL_BYTES = 1024 * 1024;

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const BIDI_ZW_C1_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u0080-\u009f]/g;
const ASCII_CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const UNSAFE_PATH_RE = /[\u0000-\u001f\u007f\u0080-\u009f\\?#]/;
const OPEN_NONCED_TAG_RE = /^<untrusted_([a-z0-9_-]+_[0-9a-f]{24})>\n/;
const INNER_TAG_RE = /<\/?untrusted_/i;

const emptyContext = () => ({ header: '', summary: '', consumers: [], dependencies: [], stackHints: [] });
const isPackageManifest = (p) => typeof p === 'string' && (p === 'package.json' || p.endsWith('/package.json'));

/** Normalize a safe repo-relative path or return null on traversal/invalid chars. */
function normalizeSafeRepoPath(p) {
  if (typeof p !== 'string' || !p || p.length > MAX_PATH_LEN || UNSAFE_PATH_RE.test(p)) return null;
  let s = p;
  while (s.startsWith('./')) s = s.slice(2);
  if (!s || s.startsWith('/') || s.endsWith('/')) return null;
  const parts = s.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return null;
  }
  return parts.join('/');
}

/** Validate one or more contiguous nonced `<untrusted_*_24hex>` blocks with clean inner bodies. */
function isWrappedBlock(text) {
  if (typeof text !== 'string') return false;
  const s = text.trim();
  if (!s) return false;
  let pos = 0;
  let blocks = 0;
  while (pos < s.length) {
    const m = OPEN_NONCED_TAG_RE.exec(s.slice(pos));
    if (!m) return false;
    const bodyStart = pos + m[0].length;
    const close = `\n</untrusted_${m[1]}>`;
    const closeIdx = s.indexOf(close, bodyStart);
    if (closeIdx < bodyStart) return false;
    if (INNER_TAG_RE.test(s.slice(bodyStart, closeIdx))) return false;
    blocks += 1;
    pos = closeIdx + close.length;
    if (pos < s.length) {
      if (s[pos] !== '\n') return false;
      while (pos < s.length && s[pos] === '\n') pos += 1;
    }
  }
  return blocks > 0;
}

/** Strip ANSI, BiDi, zero-width, C1, and ASCII control chars BEFORE canonical secret redaction. */
function sanitizeContextText(text, maxChars = MAX_CONTEXT_CHARS) {
  if (typeof text !== 'string' || !text) return '';
  const limit = typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars >= 0
    ? Math.floor(maxChars)
    : MAX_CONTEXT_CHARS;
  if (limit === 0) return '';
  const cleaned = text
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_OSC_RE, '')
    .replace(BIDI_ZW_C1_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2028\u2029]/g, '\n')
    .replace(/\t/g, ' ')
    .replace(ASCII_CTRL_RE, '');
  const redacted = redactForLog(cleaned, Math.max(limit * 2, 1600));
  return redacted.replace(/[ ]{2,}/g, ' ').replace(/[ ]*\n[ ]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, limit);
}

/** Per-request caching + in-flight dedupe fetcher with memory caps (errors never poison cache). */
function createCachedRepoFetcher(initialContents, readFile, opts = {}) {
  const maxBytes = typeof opts.maxBytes === 'number' && opts.maxBytes > 0 ? Math.floor(opts.maxBytes) : MAX_FETCH_BYTES;
  const maxEntries = typeof opts.maxEntries === 'number' && opts.maxEntries > 0 ? Math.floor(opts.maxEntries) : MAX_CACHE_ENTRIES;
  const maxTotalBytes = typeof opts.maxTotalBytes === 'number' && opts.maxTotalBytes > 0 ? Math.floor(opts.maxTotalBytes) : MAX_CACHE_TOTAL_BYTES;
  const cache = new Map();
  const inFlight = new Map();
  let totalBytes = 0;

  const store = (key, val) => {
    if (cache.has(key) || cache.size >= maxEntries) return;
    if (typeof val === 'string') {
      if (totalBytes + val.length > maxTotalBytes) return;
      totalBytes += val.length;
    }
    cache.set(key, val);
  };

  if (initialContents && typeof initialContents === 'object') {
    for (const [k, v] of Object.entries(initialContents)) {
      const norm = normalizeSafeRepoPath(k);
      if (norm && typeof v === 'string') store(norm, v.length > maxBytes ? v.slice(0, maxBytes) : v);
    }
  }

  return async function cachedFetch(filePath) {
    const key = normalizeSafeRepoPath(filePath);
    if (!key) return null;
    if (cache.has(key)) return cache.get(key);
    if (typeof readFile !== 'function') return null;
    if (inFlight.has(key)) return inFlight.get(key);
    const pending = Promise.resolve().then(() => readFile(key)).then(
      (val) => {
        inFlight.delete(key);
        if (typeof val === 'string') {
          const bounded = val.length > maxBytes ? val.slice(0, maxBytes) : val;
          store(key, bounded);
          return bounded;
        }
        store(key, null);
        return null;
      },
      () => { inFlight.delete(key); return null; },
    );
    inFlight.set(key, pending);
    return pending;
  };
}

function createBoundedFetcher(fetchFile, { maxFetches = MAX_FETCH_COUNT, maxBytes = MAX_FETCH_BYTES, timeoutMs = MAX_FETCH_TIMEOUT_MS } = {}) {
  let totalFetches = 0;
  let nonManifestFetches = 0;
  const nonManifestCap = Math.max(0, maxFetches - 1);

  return async function boundedFetch(targetPath) {
    const safePath = normalizeSafeRepoPath(targetPath);
    if (!safePath) return null;
    const isManifest = isPackageManifest(safePath);
    if (totalFetches >= maxFetches || (!isManifest && nonManifestFetches >= nonManifestCap)) return null;
    totalFetches += 1;
    if (!isManifest) nonManifestFetches += 1;

    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => fetchFile(safePath)),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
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

function sanitizeAllFiles(allFiles, safeFilePath) {
  const dir = safeFilePath.includes('/') ? `${safeFilePath.slice(0, safeFilePath.lastIndexOf('/') + 1)}` : '';
  const seen = new Set();
  const manifests = [];
  const sameDir = [];
  const rest = [];
  for (const raw of allFiles) {
    const p = normalizeSafeRepoPath(raw);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    if (isPackageManifest(p)) manifests.push(p);
    else if (p === safeFilePath || (dir && p.startsWith(dir))) sameDir.push(p);
    else if (rest.length < MAX_ALL_FILES) rest.push(p);
  }
  return [...manifests, ...sameDir, ...rest].slice(0, MAX_ALL_FILES);
}

/** Best-effort async context builder around `enrichFixContext`. Never throws. */
async function buildFixContextBlock({ filePath, fileContent, fileContents, allFiles, fetchFile, wrapRepoText, timeoutMs } = {}) {
  try {
    const safeFilePath = normalizeSafeRepoPath(filePath);
    const content = typeof fileContent === 'string' ? fileContent : fileContents;
    if (!safeFilePath || typeof content !== 'string' || !Array.isArray(allFiles) || typeof fetchFile !== 'function') {
      return emptyContext();
    }
    if (wrapRepoText !== undefined && typeof wrapRepoText !== 'function') return emptyContext();
    const wrapper = wrapRepoText || defaultWrapRepoText;
    const effectiveTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.floor(timeoutMs), MAX_TIMEOUT_CAP_MS)
      : MAX_FETCH_TIMEOUT_MS;
    const safeFiles = sanitizeAllFiles(allFiles, safeFilePath);
    const boundedFetch = createBoundedFetcher(fetchFile, { timeoutMs: effectiveTimeout });
    const ctx = await enrichFixContext({ filePath: safeFilePath, fileContents: content, allFiles: safeFiles, fetchFile: boundedFetch });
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

/**
 * Combine `conventionsHeader` and `contextBlock` with explicit wrapping mode:
 * - `{ wrapped: false }`: raw sanitized text for `prepareWholeFile` (never emits `<untrusted_*>` tags).
 * - `{ wrapped: true }` (default): strictly valid nonced `<untrusted_*>` blocks; spoofed/raw inputs are sanitized & wrapped.
 */
function mergeFixPromptContext(conventionsHeader, contextBlock, { wrapped = true } = {}) {
  const formatSection = (s) => (s.startsWith('FILE CONTEXT:') ? s : `FILE CONTEXT:\n${s}`);
  const base = typeof conventionsHeader === 'string' ? conventionsHeader.trim() : '';

  if (wrapped === false) {
    const rawCtx = contextBlock && typeof contextBlock === 'object'
      ? (typeof contextBlock.summary === 'string' ? contextBlock.summary : '')
      : (typeof contextBlock === 'string' && !isWrappedBlock(contextBlock) ? contextBlock : '');
    const clean = sanitizeContextText(rawCtx, MAX_CONTEXT_CHARS);
    return clean ? (base ? `${base}\n\n${formatSection(clean)}` : formatSection(clean)) : base;
  }

  let wrappedBase = '';
  if (base) {
    if (isWrappedBlock(base)) wrappedBase = base;
    else {
      const cleanBase = sanitizeContextText(base, Math.max(base.length, MAX_CONTEXT_CHARS));
      if (cleanBase) wrappedBase = defaultWrapRepoText('repo-conventions', cleanBase);
    }
  }

  let wrappedCtx = '';
  if (contextBlock && typeof contextBlock === 'object') {
    if (typeof contextBlock.header === 'string' && isWrappedBlock(contextBlock.header)) wrappedCtx = contextBlock.header.trim();
    else if (typeof contextBlock.summary === 'string') {
      const clean = sanitizeContextText(contextBlock.summary, MAX_CONTEXT_CHARS);
      if (clean) wrappedCtx = defaultWrapRepoText('fix-context', formatSection(clean));
    }
  } else if (typeof contextBlock === 'string' && contextBlock.trim()) {
    const ctxText = contextBlock.trim();
    if (isWrappedBlock(ctxText)) wrappedCtx = ctxText;
    else {
      const clean = sanitizeContextText(ctxText, MAX_CONTEXT_CHARS);
      if (clean) wrappedCtx = defaultWrapRepoText('fix-context', formatSection(clean));
    }
  }

  return [wrappedBase, wrappedCtx].filter(Boolean).join('\n');
}

module.exports = {
  MAX_CONTEXT_CHARS,
  MAX_FETCH_TIMEOUT_MS,
  MAX_FETCH_COUNT,
  MAX_FETCH_BYTES,
  MAX_ALL_FILES,
  normalizeSafeRepoPath,
  isWrappedBlock,
  sanitizeContextText,
  createCachedRepoFetcher,
  buildFixContextBlock,
  mergeFixPromptContext,
};
