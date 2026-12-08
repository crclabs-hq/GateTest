"use strict";

/**
 * SSRF guard for user-supplied URLs — shared by /api/web/scan and
 * /api/wp/scan (both accept ANY URL from an unauthenticated caller and
 * fetch it server-side, no signup required).
 *
 * Previously each route had its own copy of a hostname-string blocklist
 * (`localhost` / `127.` / `10.` / etc.) with two gaps: no DNS resolution
 * (a domain the attacker controls can resolve to 127.0.0.1 or the cloud
 * metadata IP — classic DNS-rebinding SSRF) and no re-validation on
 * redirect (a URL that passes the initial check can 302 to an internal
 * address and the fetch would follow it). This module is the ONE validator;
 * it exists once so the routes can't drift the way their old duplicated
 * `parseUrl` already had.
 *
 * What it checks is ONE url. A fetcher that follows redirects must run it on
 * every hop: src/core/guarded-fetch.js is the one helper that does, and every
 * outbound fetch of a customer-supplied URL goes through it. A fetcher built on
 * node:http / node:net (no fetch) uses `guardedLookup` + `literalHostBlockReason`
 * below as its connect-time check instead.
 *
 * Layers:
 *   1. Hostname-shape validation — reuses pentest/dns-verify.js's
 *      validateDomainForProbing(), which already covers more ground than
 *      a plain private-range blocklist (0.x, metadata hostnames by name,
 *      reserved TLDs).
 *   2. DNS resolution + resolved-IP validation — every address a hostname
 *      resolves to is checked, not just the literal string. The addresses are
 *      returned (`addresses`) so a caller that can pin the connection to them
 *      (node:http `lookup`) closes the resolve-then-connect window; fetch() has
 *      no such hook, so a fetch-based caller keeps that (millisecond) window.
 *   3. Connect-time `guardedLookup` for node-socket callers: the address that
 *      is actually dialled is the one that was checked.
 */

const dns = require("dns").promises;
const dnsCallbacks = require("dns");
const net = require("net");
const { validateDomainForProbing } = require("./pentest/dns-verify");

/**
 * The internal service mesh, 10.77.0.0/24. It sits inside 10.0.0.0/8 today, so the RFC 1918 row
 * below already refuses it; it is named on its own so narrowing that row (a customer who really
 * runs a 10.x network) can never expose the mesh. It is also denied unconditionally, like the
 * metadata addresses: no `allowAddresses` exemption reaches it (isInternalMeshAddress).
 */
const INTERNAL_MESH_V4 = /^10\.77\.0\./;

const PRIVATE_V4_RANGES = [
  /^127\./,
  INTERNAL_MESH_V4,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^0\./,
  /^172\.(1[6-9]|2[0-9]|3[0-1])\./,
  // 100.64.0.0/10 — carrier-grade NAT AND the Tailscale tailnet range. The
  // production box is on Tailscale (memory: that is how Craig reaches it),
  // so a scan of http://100.x.y.z would have probed our own tailnet.
  /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./,
  /^192\.0\.0\./,           // 192.0.0.0/24 IETF protocol assignments (RFC 6890)
  /^192\.31\.196\./,       // 192.31.196.0/24 AS112-v4 (RFC 7535)
  /^192\.52\.193\./,       // 192.52.193.0/24 AMT (RFC 7450)
  /^192\.88\.99\./,        // 192.88.99.0/24 6to4 relay anycast (deprecated)
  /^192\.175\.48\./,       // 192.175.48.0/24 direct delegation AS112 (RFC 7534)
  /^198\.1[89]\./,          // 198.18.0.0/15 benchmark
  /^(22[4-9]|23[0-9])\./,    // 224.0.0.0/4 multicast
  /^(24[0-9]|25[0-5])\./,    // 240.0.0.0/4 reserved + broadcast
];

/** `a.b.c.d` for a pair of 16-bit IPv6 groups (the embedded IPv4 of a mapped / translated address). */
function v4FromGroups(hi, lo) {
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/**
 * Strict dotted quad: exactly four decimal octets, 0-255, no leading zeros (`010` is octal to
 * some stacks). Anything else is not an address we can judge, so it is refused. `dns.lookup`
 * answers canonical forms, so the real path never meets the refusals.
 */
function isCanonicalV4(ip) {
  const m = ip.match(/^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/);
  return Boolean(m) && m.slice(1).every((o) => Number(o) <= 255);
}

function isPrivateV4(ip) {
  if (!isCanonicalV4(ip)) return true; // not an address we can read: fail closed
  return ip === "169.254.169.254" || PRIVATE_V4_RANGES.some((re) => re.test(ip));
}

/**
 * IPv6 text to eight 16-bit groups, or null when it is not a well-formed
 * address. Handles `::` compression, an embedded dotted IPv4 tail and a zone id,
 * so `0:0:0:0:0:0:0:1`, `::ffff:7f00:1` and `::ffff:127.0.0.1` are all seen as
 * what they are (a prefix test on the text sees only one spelling of each).
 */
function parseIPv6(text) {
  let s = text.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const dotted = s.match(/^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) {
    const o = dotted[2].split(".").map(Number);
    if (o.some((n) => n > 255)) return null;
    s = `${dotted[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

function isPrivateV6(ip) {
  const g = parseIPv6(ip);
  if (!g) return true; // not an address we can read: fail closed
  const lowZeros = g.slice(0, 6).every((n) => n === 0);
  if (lowZeros) return true; // ::/96 — unspecified, loopback and the deprecated IPv4-compatible form
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return isPrivateV4(v4FromGroups(g[6], g[7])); // ::ffff:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((n) => n === 0)) return isPrivateV4(v4FromGroups(g[6], g[7])); // 64:ff9b::/96 NAT64
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true; // 64:ff9b:1::/48 local-use NAT64
  if (g.slice(0, 4).every((n) => n === 0) && g[4] === 0xffff && g[5] === 0) return true; // ::ffff:0:0/96 SIIT
  if (g[0] === 0x2002) return isPrivateV4(v4FromGroups(g[1], g[2])); // 2002::/16 6to4
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true; // fe80::/10 link-local, fec0::/10 site-local
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // 2001:db8::/32 documentation
  if (g[0] === 0x2001 && g[1] === 0) return true; // 2001::/32 Teredo (embeds IPv4)
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x20) return true; // 2001:20::/28 ORCHIDv2
  return false;
}

/**
 * The internal mesh, by canonical parse, in any spelling an address can arrive in: dotted quad,
 * IPv4-mapped (::ffff:10.77.0.5, ::ffff:a4d:5), NAT64 or 6to4. Denied before any exemption.
 */
function isInternalMeshAddress(ip) {
  if (!ip || typeof ip !== "string") return false;
  const host = ip.replace(/^\[|\]$/g, "");
  if (!host.includes(":")) return isCanonicalV4(host) && INTERNAL_MESH_V4.test(host);
  const g = parseIPv6(host);
  if (!g) return false;
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return isInternalMeshAddress(v4FromGroups(g[6], g[7]));
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((n) => n === 0)) return isInternalMeshAddress(v4FromGroups(g[6], g[7]));
  if (g[0] === 0x2002) return isInternalMeshAddress(v4FromGroups(g[1], g[2]));
  return false;
}

const METADATA_V4 = new Set(["100.100.100.200"]); // Alibaba; the rest of the family is 169.254.0.0/16
const METADATA_NAMES = new Set(["metadata.google.internal", "metadata", "instance-data"]);

/**
 * Cloud-metadata address, by canonical parse: the whole 169.254.0.0/16 link-local range
 * (AWS/GCP/Azure/ECS task metadata), 100.100.100.200, fd00:ec2::254, and any of those carried
 * inside IPv4-mapped (::ffff:), NAT64 (64:ff9b::/96) or 6to4 (2002::/16) IPv6. The ONE
 * definition (Doctrine 4): denied unconditionally, before any scope exemption. Unreadable = false
 * here; the private-range predicate already fails closed on those.
 */
function isMetadataAddress(ip) {
  if (!ip || typeof ip !== "string") return false;
  const host = ip.replace(/^\[|\]$/g, "");
  if (!host.includes(":")) return isCanonicalV4(host) && (host.startsWith("169.254.") || METADATA_V4.has(host));
  const g = parseIPv6(host);
  if (!g) return false;
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g.slice(2, 7).every((n) => n === 0) && g[7] === 0x254) return true;
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return isMetadataAddress(v4FromGroups(g[6], g[7]));
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((n) => n === 0)) return isMetadataAddress(v4FromGroups(g[6], g[7]));
  if (g[0] === 0x2002) return isMetadataAddress(v4FromGroups(g[1], g[2]));
  return false;
}

/** A metadata host: by address (any spelling) or by well-known name. */
function isMetadataHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  return METADATA_NAMES.has(h) || isMetadataAddress(h);
}

/**
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateOrReservedIp(ip) {
  if (!ip || typeof ip !== "string") return true;
  return ip.includes(":") ? isPrivateV6(ip) : isPrivateV4(ip);
}

/**
 * Parse and fully validate a user-supplied URL. Coerces a bare host (no
 * scheme) to https://, matching the scan routes' existing behaviour.
 *
 * @param {string} input
 * @param {object} [opts]
 * @param {{ lookup: Function }} [opts._dnsAdapter] — test injection point;
 *   defaults to the real `dns.promises`. Must expose an async
 *   `lookup(hostname, { all: true })` returning `[{ address, family }]`.
 * @returns {Promise<{ ok: true, url: URL } | { ok: false, reason: string }>}
 */
async function resolveAndValidateUrl(input, opts = {}) {
  if (!input || typeof input !== "string") return { ok: false, reason: "empty" };
  let raw = input.trim();
  if (!raw) return { ok: false, reason: "empty" };
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;

  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid-url" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: "unsupported-protocol" };
  }

  const shapeCheck = validateDomainForProbing(url.hostname);
  if (!shapeCheck.ok) {
    return { ok: false, reason: shapeCheck.reason };
  }

  const resolver = opts._dnsAdapter && typeof opts._dnsAdapter.lookup === "function"
    ? opts._dnsAdapter
    : dns;

  let addresses;
  try {
    addresses = await resolver.lookup(url.hostname, { all: true });
  } catch {
    return { ok: false, reason: "dns-resolution-failed" };
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    return { ok: false, reason: "dns-resolution-empty" };
  }
  const resolved = [];
  for (const addr of addresses) {
    const address = typeof addr === "string" ? addr : addr && addr.address;
    if (isPrivateOrReservedIp(address)) {
      return { ok: false, reason: "resolves-to-private-address" };
    }
    resolved.push(address);
  }

  return { ok: true, url, addresses: resolved };
}

/**
 * Why a URL's host is refused without asking DNS, or null. An IP literal never
 * reaches a `lookup` (Node dials it directly), so a node-socket caller checks it
 * here, before any socket is opened.
 *
 * @param {string} hostname — `URL.hostname` (IPv6 literals arrive bracketed)
 * @returns {string|null}
 */
function literalHostBlockReason(hostname) {
  const host = String(hostname || "").replace(/^\[|\]$/g, "");
  return net.isIP(host) && isPrivateOrReservedIp(host) ? "resolves-to-private-address" : null;
}

/**
 * A `net` / `http` / `tls` `lookup` that refuses private and reserved addresses
 * at connect time, so the address that is dialled is the address that was
 * checked (a name that passed validation and then rebinds is refused).
 */
function makeGuardedLookup({ allowAddresses = [], lookup = null } = {}) {
  const allowed = new Set(allowAddresses);
  return function guardedLookupWith(hostname, options, callback) {
    const opts = typeof options === "function" ? {} : options;
    const done = typeof options === "function" ? options : callback;
    (lookup || dnsCallbacks.lookup)(hostname, opts, (err, address, family) => {
      if (err) return done(err);
      const list = Array.isArray(address) ? address : [{ address, family }];
      for (const a of list) {
        if (isMetadataAddress(a.address) || isInternalMeshAddress(a.address)) return done(new Error("resolves-to-private-address")); // never exempt
        if (isPrivateOrReservedIp(a.address) && !allowed.has(a.address)) return done(new Error("resolves-to-private-address"));
      }
      return done(null, address, family);
    });
  };
}

/** The default guard: no private or reserved address is ever dialled. */
const guardedLookup = makeGuardedLookup();

/**
 * Make a Playwright browser context refuse every network request, redirect hops included,
 * whose host is (or resolves to) a private or reserved address. A browser follows redirects
 * inside Chromium, outside guardedFetch, so the route handler is the only place each hop is seen.
 * Register it AFTER any other context.route (the last-registered handler runs first and passes
 * the request on with route.fallback()). Non-network schemes (data:, blob:, about:) pass.
 * Verdicts are cached per host for the life of the context. DNS rebinding between this check
 * and Chromium's own lookup is not closed (needs a proxy or an undici-class hook; D-AU).
 *
 * @param {{ route: Function, addInitScript: Function, routeWebSocket?: Function }} context
 * @param {{ onBlocked?: (url: string, reason: string) => void, validate?: Function, dnsAdapter?: object }} [opts]
 */
async function guardBrowserContext(context, opts = {}) {
  const verdicts = new Map();
  const validate = opts.validate || ((u) => resolveAndValidateUrl(u, opts.dnsAdapter ? { _dnsAdapter: opts.dnsAdapter } : {}));
  await context.route("**/*", async (route) => {
    const href = route.request().url();
    let host;
    try {
      const u = new URL(href);
      if (u.protocol !== "http:" && u.protocol !== "https:") return route.fallback();
      host = u.host;
    } catch {
      return route.abort("blockedbyclient"); // error-ok: an unparseable URL is refused, not fetched
    }
    if (!verdicts.has(host)) verdicts.set(host, validate(href).catch(() => ({ ok: false, reason: "validation-failed" })));
    const verdict = await verdicts.get(host);
    if (verdict && verdict.ok === true) return route.fallback();
    if (typeof opts.onBlocked === "function") opts.onBlocked(href, (verdict && verdict.reason) || "blocked");
    return route.abort("blockedbyclient");
  });
  await guardWebSockets(context, validate, opts.onBlocked);
  await guardWebRtc(context);
}

/** Init script for a Playwright without routeWebSocket: no page may open a WebSocket at all. */
const WEBSOCKET_REFUSAL_SCRIPT =
  "window.WebSocket = function WebSocket() { throw new DOMException('WebSocket refused by the hosted scan egress guard', 'SecurityError'); };";

/**
 * Init script installed on every hosted browser context to strip WebRTC/STUN/TURN/ICE APIs
 * before any untrusted page script executes. `context.route()` and `routeWebSocket()` only
 * intercept HTTP/WS; WebRTC can open direct UDP/TCP sockets to internal/RFC1918/metadata hosts.
 */
const WEBRTC_REFUSAL_SCRIPT = `(() => {
  try { Object.defineProperty(globalThis, "RTCPeerConnection", { value: undefined, configurable: false, writable: false }); } catch { globalThis.RTCPeerConnection = undefined; }
  try { Object.defineProperty(globalThis, "webkitRTCPeerConnection", { value: undefined, configurable: false, writable: false }); } catch { globalThis.webkitRTCPeerConnection = undefined; }
  try { Object.defineProperty(globalThis, "mozRTCPeerConnection", { value: undefined, configurable: false, writable: false }); } catch { globalThis.mozRTCPeerConnection = undefined; }
  try { Object.defineProperty(globalThis, "RTCDataChannel", { value: undefined, configurable: false, writable: false }); } catch { globalThis.RTCDataChannel = undefined; }
})();`;

/**
 * Strip WebRTC globals from every page in a hosted browser context (fail closed).
 * Unlike HTTP and WebSocket, STUN/TURN/ICE probes bypass both `context.route()` and
 * `context.routeWebSocket()`, so every hosted context disables WebRTC unconditionally.
 */
async function guardWebRtc(context) {
  if (!context || typeof context.addInitScript !== "function") {
    throw new Error("ssrf-guard: this browser context cannot disable WebRTC (no addInitScript)");
  }
  await context.addInitScript(WEBRTC_REFUSAL_SCRIPT);
}

/**
 * context.route never sees a WebSocket, so a scanned page could open one to a private address.
 * With routeWebSocket (Playwright 1.48+) each ws/wss target gets the same verdict as an HTTP
 * request: public targets are connected through, private ones are closed. Without it, an init
 * script removes WebSocket from every page (fail closed; an init script cannot resolve DNS, so it
 * could not classify a name). DNS rebinding between this check and Chromium's lookup stays open (D-AU).
 */
async function guardWebSockets(context, validate, onBlocked) {
  if (typeof context.routeWebSocket === "function") {
    await context.routeWebSocket(/.*/, async (ws) => {
      const href = ws.url();
      let verdict;
      try {
        const u = new URL(href);
        u.protocol = u.protocol === "wss:" ? "https:" : "http:";
        verdict = await validate(u.href);
      } catch {
        verdict = { ok: false, reason: "validation-failed" };
      }
      if (verdict && verdict.ok === true) return ws.connectToServer();
      if (typeof onBlocked === "function") onBlocked(href, (verdict && verdict.reason) || "blocked");
      return ws.close({ code: 1008, reason: "blocked by egress guard" });
    });
    return;
  }
  if (typeof context.addInitScript !== "function") {
    throw new Error("ssrf-guard: this browser context cannot guard WebSockets (no routeWebSocket, no addInitScript)");
  }
  await context.addInitScript(WEBSOCKET_REFUSAL_SCRIPT);
}

/**
 * Wrap a launched Playwright browser so every context and page it creates is guarded
 * (guardBrowserContext). `hosted` other than true returns the browser untouched: a local run on
 * the operator's machine may crawl localhost. Every file that launches a browser calls this once
 * at launch; tests/ssrf-browser-guard.test.js fails any browser-creating file that does not.
 */
/** A service worker's fetches bypass context.route, so a hosted context never lets one register. */
function withBlockedServiceWorkers(args) {
  return [{ ...(args[0] || {}), serviceWorkers: "block" }, ...args.slice(1)];
}

const GUARDED = Symbol.for("gatetest.guardedBrowser");
function guardBrowser(browser, hosted) {
  if (hosted !== true || !browser || browser[GUARDED]) return browser;
  browser[GUARDED] = true;
  const newContext = browser.newContext.bind(browser);
  const newPage = typeof browser.newPage === "function" ? browser.newPage.bind(browser) : null;
  browser.newContext = async (...args) => {
    const context = await newContext(...withBlockedServiceWorkers(args));
    await guardBrowserContext(context);
    return context;
  };
  if (newPage) {
    browser.newPage = async (...args) => {
      const page = await newPage(...withBlockedServiceWorkers(args));
      await guardBrowserContext(page.context());
      return page;
    };
  }
  return browser;
}

/** What a node:http / node:net fetcher applies when the scan is hosted: `{ lookup, blockReason }`. */
const NODE_EGRESS_GUARD = Object.freeze({ lookup: guardedLookup, blockReason: literalHostBlockReason });

module.exports = {
  resolveAndValidateUrl,
  isPrivateOrReservedIp,
  isMetadataAddress,
  isInternalMeshAddress,
  INTERNAL_MESH_V4,
  isMetadataHost,
  literalHostBlockReason,
  guardedLookup,
  makeGuardedLookup,
  NODE_EGRESS_GUARD,
  WEBRTC_REFUSAL_SCRIPT,
  guardWebRtc,
  guardBrowserContext,
  guardBrowser,
  withBlockedServiceWorkers,
};
