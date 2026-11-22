'use strict';
/**
 * The client IP of a request — the ONE place GateTest derives it.
 *
 * Every per-IP decision on the site keys on this value: the rate limits
 * (lib/rate-limit.js createLimiter, every route that uses a preset), the admin
 * lockout, password sign-in throttling, finding feedback and dismissals, the
 * recipes API. Before this file existed five readers each trusted the FIRST
 * X-Forwarded-For entry, and that entry is whatever the client typed: one
 * `X-Forwarded-For: 1.2.3.4` header and every limit keyed on it was bypassed
 * (a fresh value per request) or aimed at someone else (an admin's address,
 * to lock them out).
 *
 * ── The rule ────────────────────────────────────────────────────────────────
 * Each proxy APPENDS the address it received the connection from, so the
 * header reads `client, proxy1, proxy2`, and only the entries written by our
 * own proxies can be believed. They are on the RIGHT. Reading from the right
 * and skipping exactly the hops we operate gives the address the outermost
 * trusted proxy saw; nothing a client sends can move that position.
 *
 * Production today (docs/deploy/PULL-DEPLOY.md "Restarts are in place, behind Caddy";
 * CLAUDE.md "Reverse proxy"): ONE proxy, Caddy on gatetest-1,
 * owns 80/443 and forwards to the Next.js process on loopback. Cloudflare is DNS-only
 * ("grey cloud": CLAUDE.md cutover status item 5, docs/deploy/JARVIS-WEB-DEPLOY.md,
 * website/app/legal/_facts.js "Traffic is not proxied through Cloudflare"),
 * so it adds no hop. Next.js fills X-Forwarded-For with the socket peer only
 * when the header is ABSENT (next/dist/server/base-server.js, `??=`), so it
 * adds none either. Hence the default: ONE trusted hop — the rightmost entry,
 * the one Traefik appended from the TCP peer it accepted.
 *
 * ── Configuration (names only; website/app/lib/env-catalogue.js) ────────────
 *   GATETEST_TRUSTED_PROXY_HOPS   integer 1–16, default 1. How many proxies
 *                                 WE run in front of the app. There is no 0:
 *                                 a Next route handler has no socket to fall
 *                                 back on, and with no proxy at all Next fills
 *                                 the header from the socket, so 1 is right.
 *   GATETEST_TRUSTED_PROXY_CIDRS  comma list of addresses/CIDRs of proxies we
 *                                 run (IPv4 and IPv6). When set it REPLACES the
 *                                 hop count: walk from the right, skip every
 *                                 entry inside a listed range, answer the first
 *                                 one outside. For a CDN in front of the box,
 *                                 list its published ranges here.
 * Setting both is allowed; the CIDR list wins. A malformed value of either
 * is not guessed at: the module uses the default (one hop) and warns once,
 * naming the variable, never its value.
 *
 * CF-Connecting-IP, True-Client-IP, X-Real-IP and the rest are NOT read.
 * Each is a single client-settable value unless a proxy we trust overwrites
 * it, and none of them sits in front of gatetest.io today. When Cloudflare
 * proxying is ever turned on, its hop is expressed here (hops 2, or its
 * ranges in the CIDR list), and the X-Forwarded-For walk already yields the
 * address Cloudflare saw — the same value CF-Connecting-IP would carry, but
 * only believed when it came through a trusted hop.
 *
 * Every returned value is re-serialised from parsed bytes (canonical IPv4
 * dotted quad, RFC 5952 IPv6, IPv4-mapped IPv6 folded to IPv4), so attacker
 * text can never become a key. Anything else is the literal 'unknown'.
 *
 * Two answers: clientIp() is the full address (audit rows and other
 * records); clientKey() is what limits and the lockout key on — the same
 * for IPv4, the /64 for IPv6. When either answer is loopback, private,
 * CGNAT, link-local, unique-local or 'unknown', a warning naming the two
 * variables (never the address) is logged once per kind: the signature of a
 * hop count that no longer matches the front door.
 *
 * With NO declared proxy (neither variable set), a caller that can see the socket (an IncomingMessage, or
 * `options.remoteAddress`) trusts the forwarded chain only when the peer is loopback, the box's own Caddy
 * (infra/caddy/Caddyfile, the app binds 127.0.0.1); any other peer reached node directly, and its socket address
 * is the client, whatever header it typed. Declaring hops or CIDRs is the operator saying what the chain is, and
 * is not second-guessed.
 *
 * Residual, by design: a Next route handler's request has NO socket, so a request that reaches Next WITHOUT Caddy
 * (only possible from the box itself, the app binds 127.0.0.1) can still choose its key with a typed header.
 * Nothing at the app layer can tell that request apart; the bind address is the control.
 *
 * Pure CommonJS, no dependencies, no `net` import (the module must load
 * anywhere `@lib/rate-limit` does). tests/client-ip.test.js pins it, and
 * fails the suite if a second reader of these headers appears.
 */

const TRUSTED_PROXY_HOPS_ENV = 'GATETEST_TRUSTED_PROXY_HOPS';
const TRUSTED_PROXY_CIDRS_ENV = 'GATETEST_TRUSTED_PROXY_CIDRS';
const DEFAULT_TRUSTED_PROXY_HOPS = 1;
const MAX_TRUSTED_PROXY_HOPS = 16;
const UNKNOWN_CLIENT_IP = 'unknown';

// A real chain is a handful of entries of at most ~47 characters each
// ("[ffff:…:ffff]:65535"). Only the right end matters, so an oversized
// header is cut from the LEFT — the attacker-controlled end — before it is
// split, and at most MAX_ENTRIES positions are ever examined.
const MAX_HEADER_CHARS = 4096;
const MAX_ENTRIES = 64;
const MAX_ENTRY_CHARS = 64;

// ─── Address parsing ─────────────────────────────────────────────────────────

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_RE = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`);
const PORT_RE = /^\d{1,5}$/;
const HEX_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;

/** Dotted-quad text → 4 bytes, or null. No leading zeros (no octal ambiguity). */
function parseIPv4Bytes(text) {
  if (!IPV4_RE.test(text)) return null;
  return Uint8Array.from(text.split('.'), Number);
}

/** IPv6 text (no brackets, no zone, no port) → 16 bytes, or null. */
function parseIPv6Bytes(text) {
  if (text.length < 2 || text.length > 45 || !/^[0-9a-fA-F:.]+$/.test(text)) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;

  const toGroups = (part, allowTrailingV4) => {
    if (part === '') return [];
    const pieces = part.split(':');
    const groups = [];
    for (let i = 0; i < pieces.length; i += 1) {
      const p = pieces[i];
      if (allowTrailingV4 && i === pieces.length - 1 && p.includes('.')) {
        const v4 = parseIPv4Bytes(p);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else if (HEX_GROUP_RE.test(p)) {
        groups.push(parseInt(p, 16));
      } else {
        return null;
      }
    }
    return groups;
  };

  let groups;
  if (halves.length === 2) {
    const head = toGroups(halves[0], false);
    const tail = toGroups(halves[1], true);
    if (!head || !tail || head.length + tail.length > 7) return null;
    groups = [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail];
  } else {
    groups = toGroups(text, true);
    if (!groups || groups.length !== 8) return null;
  }
  const bytes = new Uint8Array(16);
  groups.forEach((g, i) => { bytes[2 * i] = g >> 8; bytes[2 * i + 1] = g & 0xff; });
  return bytes;
}

/** ::ffff:a.b.c.d → the 4 IPv4 bytes; anything else → null. */
function unmapIPv4(bytes16) {
  for (let i = 0; i < 10; i += 1) if (bytes16[i] !== 0) return null;
  if (bytes16[10] !== 0xff || bytes16[11] !== 0xff) return null;
  return bytes16.slice(12);
}

/** 16 bytes → RFC 5952 text (lowercase, no leading zeros, longest zero run ≥2 compressed, first on a tie). */
function formatIPv6(bytes16) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes16[i] << 8) | bytes16[i + 1]);
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) { i += 1; continue; }
    let j = i;
    while (j < 8 && groups[j] === 0) j += 1;
    if (j - i > bestLen) { bestStart = i; bestLen = j - i; }
    i = j;
  }
  const hex = (gs) => gs.map((g) => g.toString(16)).join(':');
  if (bestLen < 2) return hex(groups);
  return `${hex(groups.slice(0, bestStart))}::${hex(groups.slice(bestStart + bestLen))}`;
}

/**
 * Parse one address as it can appear in a forwarding header or a socket:
 * `1.2.3.4`, `1.2.3.4:port`, `2001:db8::1`, `[2001:db8::1]`,
 * `[2001:db8::1]:port`, `::ffff:1.2.3.4`. Zone ids, quotes, obfuscated
 * IPv4 (octal, hex, short forms), and anything else are refused.
 *
 * @param {unknown} raw
 * @returns {{ family: 4|6, bytes: Uint8Array, text: string } | null}
 */
function parseAddress(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (s === '' || s.length > MAX_ENTRY_CHARS) return null;

  if (s.startsWith('[')) {
    const close = s.indexOf(']');
    if (close === -1) return null;
    const rest = s.slice(close + 1);
    if (rest !== '' && !(rest.startsWith(':') && PORT_RE.test(rest.slice(1)) && Number(rest.slice(1)) <= 65535)) return null;
    s = s.slice(1, close);
    if (!s.includes(':')) return null; // brackets are for IPv6 only
  } else {
    const colons = (s.match(/:/g) || []).length;
    if (colons === 1) { // IPv4 with a port
      const [host, port] = s.split(':');
      if (!PORT_RE.test(port) || Number(port) > 65535 || !IPV4_RE.test(host)) return null;
      s = host;
    }
  }

  const v4 = parseIPv4Bytes(s);
  if (v4) return { family: 4, bytes: v4, text: Array.from(v4).join('.') };
  const v6 = parseIPv6Bytes(s);
  if (!v6) return null;
  const mapped = unmapIPv4(v6);
  if (mapped) return { family: 4, bytes: mapped, text: Array.from(mapped).join('.') };
  return { family: 6, bytes: v6, text: formatIPv6(v6) };
}

/**
 * The canonical text of an address, or null when it is not one.
 * @param {unknown} raw
 * @returns {string|null}
 */
function normaliseIp(raw) {
  const a = parseAddress(raw);
  return a ? a.text : null;
}

/**
 * `10.0.0.0/8`, `2001:db8::/32`, or a bare address (a single host).
 * An IPv4-mapped IPv6 range is folded to IPv4, like the addresses it is
 * compared with. Bits outside the prefix must be zero (a typo such as
 * `10.0.0.1/8` is refused rather than silently widened).
 */
function parseCidr(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const slash = s.indexOf('/');
  const addrText = slash === -1 ? s : s.slice(0, slash);
  const v4 = parseIPv4Bytes(addrText);
  let family;
  let bytes;
  let offset = 0;
  if (v4) { family = 4; bytes = v4; }
  else {
    const v6 = parseIPv6Bytes(addrText);
    if (!v6) return null;
    const mapped = unmapIPv4(v6);
    if (mapped) { family = 4; bytes = mapped; offset = 96; }
    else { family = 6; bytes = v6; }
  }
  const maxBits = family === 4 ? 32 : 128;
  let prefix = maxBits;
  if (slash !== -1) {
    const p = s.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return null;
    prefix = Number(p) - offset;
    if (prefix < 0 || prefix > maxBits) return null;
  }
  for (let bit = prefix; bit < maxBits; bit += 1) {
    if (bytes[bit >> 3] & (0x80 >> (bit & 7))) return null;
  }
  return { family, bytes, prefix };
}

function cidrContains(cidr, addr) {
  if (cidr.family !== addr.family) return false;
  const full = cidr.prefix >> 3;
  for (let i = 0; i < full; i += 1) if (cidr.bytes[i] !== addr.bytes[i]) return false;
  const rem = cidr.prefix & 7;
  if (rem === 0) return true;
  const mask = (0xff << (8 - rem)) & 0xff;
  return (cidr.bytes[full] & mask) === (addr.bytes[full] & mask);
}

// ─── Configuration ───────────────────────────────────────────────────────────

const LOOPBACK_V4 = parseCidr('127.0.0.0/8');
const LOOPBACK_V6 = parseCidr('::1/128');

const warned = new Set();
function warnOnce(key, message) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[client-ip] ${message}`);
}

let cache = { hopsRaw: undefined, cidrsRaw: undefined, config: null };

/**
 * Resolve the trust configuration from an env object.
 * @param {Record<string, string|undefined>} [env]
 * `declared` is true only when the operator set a valid hop count or CIDR list; the built-in default is not a declaration.
 * @returns {{ mode: 'hops', hops: number, problems: string[], declared: boolean } | { mode: 'cidrs', cidrs: object[], problems: string[], declared: boolean }}
 */
function resolveTrustConfig(env = process.env) {
  const hopsRaw = env.GATETEST_TRUSTED_PROXY_HOPS;
  const cidrsRaw = env.GATETEST_TRUSTED_PROXY_CIDRS;
  if (cache.config && cache.hopsRaw === hopsRaw && cache.cidrsRaw === cidrsRaw) return cache.config;

  const problems = [];
  let config = null;

  const cidrText = typeof cidrsRaw === 'string' ? cidrsRaw.trim() : '';
  if (cidrText !== '') {
    const parts = cidrText.split(',').map((p) => p.trim()).filter((p) => p !== '');
    const cidrs = parts.map(parseCidr);
    if (cidrs.length > 0 && cidrs.every(Boolean)) {
      config = { mode: 'cidrs', cidrs, problems, declared: true };
    } else {
      problems.push(`${TRUSTED_PROXY_CIDRS_ENV} has an entry that is not an address or CIDR; using ${DEFAULT_TRUSTED_PROXY_HOPS} trusted hop`);
    }
  }

  if (!config) {
    let hops = DEFAULT_TRUSTED_PROXY_HOPS;
    let declared = false;
    const hopsText = typeof hopsRaw === 'string' ? hopsRaw.trim() : '';
    if (hopsText !== '') {
      // 1..16 only. 0 ("ignore the header, use the socket") is refused: a
      // Next route handler's request has no socket, so 0 would key EVERY
      // visitor on 'unknown' — one global bucket and a global admin lockout
      // (PR 6992 review B2). With no proxy at all, 1 is still right: Next
      // fills the header with the socket peer when it is absent.
      if (/^\d{1,2}$/.test(hopsText) && Number(hopsText) >= 1 && Number(hopsText) <= MAX_TRUSTED_PROXY_HOPS) {
        if (cidrText === '') { hops = Number(hopsText); declared = true; }
      } else {
        problems.push(`${TRUSTED_PROXY_HOPS_ENV} is not an integer 1-${MAX_TRUSTED_PROXY_HOPS}; using ${DEFAULT_TRUSTED_PROXY_HOPS}`);
      }
    }
    config = { mode: 'hops', hops, problems, declared };
  }

  for (const p of problems) warnOnce(p, p);
  cache = { hopsRaw, cidrsRaw, config };
  return config;
}

// ─── Header access ───────────────────────────────────────────────────────────

function headerBag(source) {
  if (!source || typeof source !== 'object') return null;
  // A fetch Headers object (or anything with .get) passed directly.
  if (typeof source.get === 'function' && !('headers' in source)) return source;
  return source.headers && typeof source.headers === 'object' ? source.headers : null;
}

/** Every line of a header, joined in order (multiple lines = one list, RFC 9110 §5.3). */
function readHeader(headers, name) {
  if (!headers) return '';
  let v;
  if (typeof headers.get === 'function') v = headers.get(name);
  else v = headers[name] !== undefined ? headers[name] : headers[name.toLowerCase()];
  if (Array.isArray(v)) v = v.filter((x) => typeof x === 'string').join(',');
  return typeof v === 'string' ? v : '';
}

function socketAddress(source, explicit) {
  if (explicit !== undefined) return parseAddress(explicit);
  const sock = source && typeof source === 'object' ? (source.socket || source.connection) : null;
  return sock && typeof sock.remoteAddress === 'string' ? parseAddress(sock.remoteAddress) : null;
}

/** The rightmost entries of the X-Forwarded-For chain, as raw strings, left→right. */
function forwardedChain(value) {
  if (!value) return [];
  let text = value;
  let truncated = false;
  if (text.length > MAX_HEADER_CHARS) {
    text = text.slice(text.length - MAX_HEADER_CHARS);
    truncated = true;
  }
  let parts = text.split(',');
  if (truncated) parts.shift(); // the cut entry is partial — and attacker-side
  if (parts.length > MAX_ENTRIES) parts = parts.slice(parts.length - MAX_ENTRIES);
  // A header consisting only of separators/whitespace carries no entries.
  if (parts.every((p) => p.trim() === '')) return [];
  return parts;
}

// ─── Safety net (PR 6992 review N1) ──────────────────────────────────────────

// A key in one of these ranges almost always means the hop count no longer
// matches the front door: Cloudflare turned orange, a gateway put in front of
// Traefik, Docker's userland proxy answering for the bridge (its gateway,
// 172.17.0.1, is inside 172.16.0.0/12). Then every client behind that hop
// shares ONE key — every limit and the admin lockout go global, silently.
const SUSPICIOUS_RANGES = [
  ['0.0.0.0/8', 'unspecified'], ['127.0.0.0/8', 'loopback'], ['10.0.0.0/8', 'private'],
  ['172.16.0.0/12', 'private (includes the Docker bridge gateway)'], ['192.168.0.0/16', 'private'],
  ['100.64.0.0/10', 'carrier-grade NAT'], ['169.254.0.0/16', 'link-local'],
  ['::/128', 'unspecified'], ['::1/128', 'loopback'], ['fc00::/7', 'unique-local'], ['fe80::/10', 'link-local'],
].map(([c, label]) => ({ cidr: parseCidr(c), label }));

/** The suspicious-range label of an address, or null. */
function suspiciousLabel(addr) {
  const hit = SUSPICIOUS_RANGES.find((r) => cidrContains(r.cidr, addr));
  return hit ? hit.label : null;
}

function warnIfSuspicious(addr) {
  const label = addr ? suspiciousLabel(addr) : "'unknown' (no readable address)";
  if (!label) return;
  // Once per kind per process, and never the address itself: the message is
  // a configuration alarm, not a log of a visitor.
  warnOnce(`suspicious:${label}`, `a request's client key is ${label}. If this is production, the proxy chain in front `
    + `of the app does not match ${TRUSTED_PROXY_HOPS_ENV} / ${TRUSTED_PROXY_CIDRS_ENV}, and every client behind that hop `
    + 'shares one rate-limit and lockout key (docs/deploy/PULL-DEPLOY.md "The real front door"). Logged once per kind.');
}

// ─── The one definition ──────────────────────────────────────────────────────

/**
 * Resolve the client address (parsed), or null for 'unknown'.
 *
 * The trust boundary is the RIGHT end of X-Forwarded-For, never the socket:
 * a Next route handler's request has no socket at all (PR 6992 review B2),
 * and behind Traefik the socket is Traefik. The rightmost entry is written
 * by our outermost-counted proxy — or, with no proxy, by Next itself from
 * the socket (`??=` in next/dist/server/base-server.js). The socket peer
 * (IncomingMessage callers, `options.remoteAddress`) is used only when the
 * header is absent.
 */
function resolveClient(source, options) {
  const config = resolveTrustConfig(options.env || process.env);
  const headers = headerBag(source);
  const chain = forwardedChain(readHeader(headers, 'x-forwarded-for'));
  if (chain.length === 0) return socketAddress(source, options.remoteAddress);

  // No declared proxy: believe the forwarded address only when the connection itself came from the machine's own
  // proxy (loopback: Caddy on 127.0.0.1, infra/Caddyfile). A peer that is anyone else reached node directly, and a
  // header it typed is not evidence: the socket address is the client. A request with no socket (a Next route
  // handler's) cannot be judged here; the bind address (127.0.0.1) is the control for those.
  if (!config.declared) {
    const peer = socketAddress(source, options.remoteAddress);
    if (peer && !cidrContains(LOOPBACK_V4, peer) && !cidrContains(LOOPBACK_V6, peer)) return peer;
  }

  if (config.mode === 'hops') {
    // hops=1 → the last entry (appended by our one proxy); fewer entries than
    // hops → the leftmost, which every proxy in the chain wrote or passed.
    const index = Math.max(0, chain.length - config.hops);
    return parseAddress(chain[index]);
  }

  // CIDR mode: walk from the right past our own proxies. The rightmost entry
  // is the direct peer of the outermost proxy that wrote; if it is not ours,
  // it is the answer, so an untrusted hop can never vouch for its left.
  let last = null;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const addr = parseAddress(chain[i]);
    if (!addr) return null; // never step past text we cannot read
    if (!config.cidrs.some((c) => cidrContains(c, addr))) return addr;
    last = addr;
  }
  // Every entry is one of our proxies: the furthest one is the best answer.
  return last;
}

/**
 * The client IP — full address, for records (audit rows, feedback, dismissals).
 * Rate limits and the lockout use clientKey() instead.
 *
 * @param {object} source   A Request / NextRequest / IncomingMessage (anything
 *                          with `.headers`), or a fetch Headers object.
 * @param {{ env?: Record<string, string|undefined>, remoteAddress?: string }} [options]
 *                          `env` defaults to process.env; `remoteAddress` is
 *                          the socket peer when the caller has one (used only
 *                          when the header is absent).
 * @returns {string}        Canonical IPv4 / IPv6 text, or 'unknown'.
 */
function clientIp(source, options = {}) {
  const addr = resolveClient(source, options);
  warnIfSuspicious(addr);
  return addr ? addr.text : UNKNOWN_CLIENT_IP;
}

/**
 * The per-client KEY for rate limits and the admin lockout: the IPv4
 * address, or the IPv6 /64 (PR 6992 review N2). One IPv6 subscriber gets a
 * whole /64 (RFC 6177 / RIPE-690), so a /128 key lets a single client rotate
 * through 2^64 fresh buckets. Text like `2001:db8:1:2::/64`.
 *
 * @param {object} source
 * @param {{ env?: Record<string, string|undefined>, remoteAddress?: string }} [options]
 * @returns {string}
 */
function clientKey(source, options = {}) {
  const addr = resolveClient(source, options);
  warnIfSuspicious(addr);
  if (!addr) return UNKNOWN_CLIENT_IP;
  if (addr.family === 4) return addr.text;
  const net = addr.bytes.slice();
  net.fill(0, 8);
  return `${formatIPv6(net)}/64`;
}

/** Test seam: forget the cached configuration and the warnings already printed. */
function _resetForTests() {
  cache = { hopsRaw: undefined, cidrsRaw: undefined, config: null };
  warned.clear();
}

/**
 * The request headers clientIp()/clientKey() read, lower-case: the ONE list. A route that proxies a
 * request to another route of ours forwards exactly these, so the inner rate limit sees the same client.
 */
const CLIENT_ADDRESS_HEADERS = Object.freeze(['x-forwarded-for']);

module.exports = {
  CLIENT_ADDRESS_HEADERS,
  clientIp,
  clientKey,
  normaliseIp,
  parseCidr,
  resolveTrustConfig,
  TRUSTED_PROXY_HOPS_ENV,
  TRUSTED_PROXY_CIDRS_ENV,
  DEFAULT_TRUSTED_PROXY_HOPS,
  MAX_TRUSTED_PROXY_HOPS,
  UNKNOWN_CLIENT_IP,
  MAX_HEADER_CHARS,
  _resetForTests,
};
