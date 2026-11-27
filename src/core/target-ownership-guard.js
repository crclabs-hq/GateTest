'use strict';

/**
 * Cryptographic Target Ownership & Sovereign SSRF Guard (`target-ownership-guard.js`).
 *
 * Fail-closed gate before any runtime assertion touches an HTTP target:
 *   - Blocks non-HTTP(S) schemes, cloud metadata hosts, obfuscated IP encodings,
 *     IPv4-mapped IPv6, RFC1918, CGNAT, link-local, unspecified, multicast, and reserved CIDRs.
 *   - Defaults `allowLoopback: false`; with `allowLoopback: true`, allows ONLY canonical
 *     loopback (`127.0.0.1`, `::1`, `localhost`, `*.localhost` resolving to loopback).
 *   - Single-lookup DNS resolution with pinned `lookup` callback (no DNS rebinding TOCTOU).
 *   - Rejects all 3xx redirects during `/.well-known/gatetest-verify.txt` fetches.
 */

const crypto = require('node:crypto');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');

const BLOCKED_METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog']);
const LINK_LOCAL_CATEGORIES = new Set(['link_local_imds', 'link_local', 'unspecified', 'unique_local']);
const IPV4_BLOCKED_CIDRS = [
  [0xff000000, 0x00000000, 'unspecified', false],
  [0xff000000, 0x0a000000, 'private_rfc1918', false],
  [0xffc00000, 0x64400000, 'cgnat', false],
  [0xff000000, 0x7f000000, 'loopback', true],
  [0xffff0000, 0xa9fe0000, 'link_local_imds', false],
  [0xfff00000, 0xac100000, 'private_rfc1918', false],
  [0xffff0000, 0xc0a80000, 'private_rfc1918', false],
  [0xf0000000, 0xe0000000, 'multicast', false],
  [0xf0000000, 0xf0000000, 'reserved', false],
];

function buildDecision(authorized, mode, reason, extra = {}) {
  return { authorized, allowed: authorized, verified: authorized, mode, reason, ...extra };
}

function uint32ToIpv4(u) {
  return [(u >>> 24) & 0xff, (u >>> 16) & 0xff, (u >>> 8) & 0xff, u & 0xff].join('.');
}

function parseIpv4Part(part) {
  if (/^0x[0-9a-f]+$/i.test(part)) return parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/.test(part)) return parseInt(part, 8);
  if (/^(0|[1-9][0-9]*)$/.test(part)) return parseInt(part, 10);
  return null;
}

function parseIpv4ToUint32(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const parts = s.split('.');
  if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
  if (parts.length === 0 || parts.length > 4) return null;
  const nums = [];
  for (let i = 0; i < parts.length; i += 1) {
    const val = parseIpv4Part(parts[i]);
    if (val === null || !Number.isSafeInteger(val) || val < 0) return null;
    nums.push(val);
  }
  for (let i = 0; i < nums.length - 1; i += 1) {
    if (nums[i] > 0xff) return null;
  }
  if (nums[nums.length - 1] > (256 ** (5 - nums.length)) - 1) return null;
  if (nums.length === 1) return nums[0] >>> 0;
  if (nums.length === 2) return ((nums[0] << 24) | nums[1]) >>> 0;
  if (nums.length === 3) return ((nums[0] << 24) | (nums[1] << 16) | nums[2]) >>> 0;
  return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
}

function parseIpv6ToHextets(raw) {
  let s = String(raw || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!s || !s.includes(':')) return null;
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4ToUint32(tail);
    if (v4 === null) return null;
    s = `${s.slice(0, lastColon)}:${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  let groups;
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = s.split(':');
    if (groups.length !== 8) return null;
  }
  const hextets = [];
  for (let i = 0; i < groups.length; i += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    hextets.push(parseInt(groups[i], 16));
  }
  return hextets;
}

function extractMappedIpv4FromHextets(h) {
  const z03 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0;
  const tail32 = ((h[6] << 16) | h[7]) >>> 0;
  if (z03 && ((h[4] === 0 && h[5] === 0xffff) || (h[4] === 0xffff && h[5] === 0))) return tail32;
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return tail32;
  if (h[0] === 0x2002) return ((h[1] << 16) | h[2]) >>> 0;
  if (z03 && h[4] === 0 && h[5] === 0 && (h[6] !== 0 || h[7] > 1)) return tail32;
  return null;
}

function extractMappedIpv4(raw) {
  const hextets = parseIpv6ToHextets(raw);
  const v4 = hextets ? extractMappedIpv4FromHextets(hextets) : null;
  return v4 === null ? null : uint32ToIpv4(v4);
}

function classifyIpv4Uint32(u) {
  const canonical = uint32ToIpv4(u);
  for (let i = 0; i < IPV4_BLOCKED_CIDRS.length; i += 1) {
    const [mask, net, category, isLoopback] = IPV4_BLOCKED_CIDRS[i];
    if (((u & mask) >>> 0) === net) return { kind: 'ipv4', canonical, blocked: true, category, isLoopback, isMapped: false };
  }
  return { kind: 'ipv4', canonical, blocked: false, category: 'public', isLoopback: false, isMapped: false };
}

function classifyIpAddress(raw) {
  const bare = String(raw || '').trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const v4 = parseIpv4ToUint32(bare);
  if (v4 !== null) return classifyIpv4Uint32(v4);
  const h = parseIpv6ToHextets(bare);
  if (h) {
    const mapped = extractMappedIpv4FromHextets(h);
    if (mapped !== null) {
      const v4Cls = classifyIpv4Uint32(mapped);
      return { ...v4Cls, kind: 'ipv6-mapped-ipv4', isMapped: true, mappedIpv4: v4Cls.canonical };
    }
    const base = { kind: 'ipv6', canonical: bare.toLowerCase(), isLoopback: false, isMapped: false };
    if (h.every((x) => x === 0)) return { ...base, blocked: true, category: 'unspecified' };
    if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return { ...base, blocked: true, category: 'loopback', isLoopback: true };
    if ((h[0] & 0xffc0) === 0xfe80) return { ...base, blocked: true, category: 'link_local' };
    if ((h[0] & 0xfe00) === 0xfc00) return { ...base, blocked: true, category: 'unique_local' };
    if ((h[0] & 0xff00) === 0xff00) return { ...base, blocked: true, category: 'multicast' };
    return { ...base, blocked: false, category: 'public' };
  }
  return { kind: 'hostname', blocked: false, category: 'hostname', isLoopback: false, isMapped: false };
}

function extractRawHost(rawUrl) {
  const s = String(rawUrl || '').trim();
  const schemeEnd = s.indexOf('://');
  if (schemeEnd === -1) return '';
  let rest = s.slice(schemeEnd + 3);
  const cut = rest.search(/[/?#]/);
  if (cut !== -1) rest = rest.slice(0, cut);
  const atIdx = rest.lastIndexOf('@');
  if (atIdx !== -1) rest = rest.slice(atIdx + 1);
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    return close !== -1 ? rest.slice(0, close + 1).toLowerCase() : rest.toLowerCase();
  }
  const colonIdx = rest.indexOf(':');
  return (colonIdx !== -1 ? rest.slice(0, colonIdx) : rest).toLowerCase();
}

function isLoopbackHost(hostname) {
  const bare = String(hostname || '').toLowerCase().trim().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  if (!bare) return false;
  if (bare === 'localhost' || bare.endsWith('.localhost')) return true;
  return classifyIpAddress(bare).isLoopback === true;
}

function isBlockedMetadataOrLinkLocal(hostname) {
  const bare = String(hostname || '').toLowerCase().trim().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  if (!bare || BLOCKED_METADATA_HOSTS.has(bare)) return true;
  const cls = classifyIpAddress(bare);
  return cls.blocked && (cls.isMapped || !cls.isLoopback);
}

function constantTimeTokenMatch(expected, actual) {
  const a = Buffer.from(String(expected || '').trim(), 'utf8');
  const b = Buffer.from(String(actual || '').trim(), 'utf8');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createPinnedLookup(address, family) {
  const fam = family === 6 ? 6 : 4;
  return function pinnedLookup(_hostname, opts, callback) {
    const cb = typeof opts === 'function' ? opts : callback;
    const all = typeof opts === 'object' && opts !== null && opts.all === true;
    process.nextTick(() => (all ? cb(null, [{ address, family: fam }]) : cb(null, address, fam)));
  };
}

async function defaultDnsLookup(hostname) {
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return Array.isArray(records) ? records : [];
}

async function resolveAndPinHost(hostname, options, expectLoopbackOnly) {
  const lookupFn = typeof options.dnsLookup === 'function' ? options.dnsLookup : defaultDnsLookup;
  let records;
  try {
    records = await lookupFn(hostname);
  } catch (err) {
    return { ok: false, reason: 'dns_resolution_failed', detail: err ? (err.code || err.message || 'lookup_error') : 'lookup_error' };
  }
  if (!Array.isArray(records) || records.length === 0) return { ok: false, reason: 'dns_resolution_failed' };

  let selected = null;
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    const addr = String((rec && rec.address) || '').trim();
    if (!addr) return { ok: false, reason: 'dns_resolution_failed' };
    const cls = classifyIpAddress(addr);
    if (cls.kind === 'hostname') return { ok: false, reason: 'dns_resolution_failed' };
    if (expectLoopbackOnly ? (!cls.isLoopback || cls.isMapped) : cls.blocked) {
      return { ok: false, reason: 'dns_resolved_blocked_ip' };
    }
    const family = rec.family === 6 || cls.kind === 'ipv6' ? 6 : 4;
    if (!selected || (selected.family === 6 && family === 4)) selected = { address: addr, family };
  }
  return { ok: true, address: selected.address, family: selected.family, pinnedLookup: createPinnedLookup(selected.address, selected.family) };
}

function fetchWellKnownText(originUrl, opts = {}) {
  const timeoutMs = typeof opts === 'number' ? opts : (Number(opts.timeoutMs) || 4000);
  const lookup = typeof opts === 'object' && opts && typeof opts.lookup === 'function' ? opts.lookup : undefined;
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };
    const verifyUrl = new URL('/.well-known/gatetest-verify.txt', originUrl);
    const transport = verifyUrl.protocol === 'https:' ? https : http;
    const reqOpts = lookup ? { method: 'GET', timeout: timeoutMs, lookup } : { method: 'GET', timeout: timeoutMs };
    const req = transport.request(verifyUrl, reqOpts, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400) { res.resume(); done({ ok: false, reason: 'redirect_blocked', statusCode: code }); return; }
      if (code !== 200) { res.resume(); done({ ok: false, reason: `http_${code}`, statusCode: code }); return; }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < 4096) body += chunk; });
      res.on('end', () => done({ ok: true, body: body.trim() }));
    });
    req.on('timeout', () => { req.destroy(); done({ ok: false, reason: 'timeout' }); });
    req.on('error', (err) => done({ ok: false, reason: err ? err.code || 'network_error' : 'network_error' }));
    req.end();
  });
}

async function verifyTargetOwnership(targetUrl, options = {}) {
  const allowLoopback = options.allowLoopback === true;
  let parsed;
  try {
    parsed = new URL(String(targetUrl || ''));
  } catch (err) {
    return buildDecision(false, 'refused', err ? 'invalid_url' : 'invalid_url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return buildDecision(false, 'refused', `disallowed_scheme:${parsed.protocol}`);
  }

  const rawBare = extractRawHost(targetUrl).replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  const bareHost = String(parsed.hostname || '').toLowerCase().trim().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  if (!bareHost || BLOCKED_METADATA_HOSTS.has(bareHost) || BLOCKED_METADATA_HOSTS.has(rawBare)) {
    return buildDecision(false, 'refused', 'blocked_metadata_or_link_local');
  }

  const hostIp = classifyIpAddress(bareHost);
  const rawIp = rawBare ? classifyIpAddress(rawBare) : hostIp;
  if (rawIp.kind === 'ipv4' && rawBare !== rawIp.canonical) {
    return buildDecision(false, 'refused', rawIp.category === 'link_local_imds' ? 'blocked_metadata_or_link_local' : 'blocked_obfuscated_ip');
  }
  if (hostIp.isMapped || rawIp.isMapped) {
    const cat = hostIp.isMapped ? hostIp.category : rawIp.category;
    return buildDecision(false, 'refused', cat === 'link_local_imds' ? 'blocked_metadata_or_link_local' : `blocked_mapped_ipv6:${cat}`);
  }

  let pinned = null;
  if (hostIp.kind === 'ipv4' || hostIp.kind === 'ipv6') {
    if (hostIp.isLoopback) {
      if (!allowLoopback) return buildDecision(false, 'refused', 'loopback_not_permitted');
      if (bareHost !== '127.0.0.1' && bareHost !== '::1') return buildDecision(false, 'refused', 'non_canonical_loopback_blocked');
      const fam = bareHost === '::1' ? 6 : 4;
      return buildDecision(true, 'loopback-sandbox', 'loopback_sandbox_allowed', {
        origin: parsed.origin, pinnedAddress: bareHost, pinnedFamily: fam, pinnedLookup: createPinnedLookup(bareHost, fam),
      });
    }
    if (hostIp.blocked) {
      const reason = LINK_LOCAL_CATEGORIES.has(hostIp.category) ? 'blocked_metadata_or_link_local' : `blocked_private_or_reserved_ip:${hostIp.category}`;
      return buildDecision(false, 'refused', reason);
    }
    const fam = hostIp.kind === 'ipv6' ? 6 : 4;
    pinned = { ok: true, address: bareHost, family: fam, pinnedLookup: createPinnedLookup(bareHost, fam) };
  } else if (bareHost === 'localhost' || bareHost.endsWith('.localhost')) {
    if (!allowLoopback) return buildDecision(false, 'refused', 'loopback_not_permitted');
    const lbPin = await resolveAndPinHost(bareHost, options, true);
    if (!lbPin.ok) return buildDecision(false, 'refused', lbPin.reason);
    return buildDecision(true, 'loopback-sandbox', 'loopback_sandbox_allowed', {
      origin: parsed.origin, pinnedAddress: lbPin.address, pinnedFamily: lbPin.family, pinnedLookup: lbPin.pinnedLookup,
    });
  }

  if (options.airgap === true) return buildDecision(false, 'refused', 'airgap_blocks_external_target');
  if (!pinned && typeof options.dnsLookup === 'function') {
    pinned = await resolveAndPinHost(bareHost, options, false);
    if (!pinned.ok) return buildDecision(false, 'refused', pinned.reason);
  }

  const expected = String(options.expectedChallengeToken || '').trim();
  if (expected.length < 16) return buildDecision(false, 'refused', 'missing_ownership_challenge_token');
  if (!pinned) {
    pinned = await resolveAndPinHost(bareHost, options, false);
    if (!pinned.ok) return buildDecision(false, 'refused', pinned.reason);
  }

  let proofText = options.suppliedProofText;
  if (typeof proofText !== 'string') {
    const fetcher = typeof options.fetchProof === 'function' ? options.fetchProof : fetchWellKnownText;
    const fetched = await fetcher(parsed, { lookup: pinned.pinnedLookup, timeoutMs: options.timeoutMs });
    if (!fetched || !fetched.ok) {
      return buildDecision(false, 'refused', `well_known_unreachable:${(fetched && fetched.reason) || 'unknown'}`);
    }
    proofText = fetched.body;
  }

  const lines = String(proofText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const matched = lines.some((line) => constantTimeTokenMatch(expected, line.replace(/^gatetest-verify=/i, '').trim()));
  if (!matched) return buildDecision(false, 'refused', 'ownership_token_mismatch');

  return buildDecision(true, 'verified-owner', 'well_known_token_verified', {
    origin: parsed.origin, pinnedAddress: pinned.address, pinnedFamily: pinned.family, pinnedLookup: pinned.pinnedLookup,
  });
}

module.exports = {
  verifyTargetOwnership,
  parseIpv4ToUint32,
  extractMappedIpv4,
  classifyIpAddress,
  createPinnedLookup,
  fetchWellKnownText,
  isLoopbackHost,
  isBlockedMetadataOrLinkLocal,
  constantTimeTokenMatch,
};
