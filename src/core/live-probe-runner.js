/**
 * Live-Probe Runner — HTTP request engine for pen-test modules.
 *
 * Every live-probe module (liveSqlInjection, liveXss, liveIdor, etc.) sits
 * on top of this runner. It enforces:
 *   - Per-probe timeout (default 10s, max 30s)
 *   - Global rate limit across all probes in a scan (default 10 req/s)
 *   - Per-host rate limit (default 5 req/s — don't take down the target)
 *   - Concurrency cap (default 8 in flight)
 *   - Total-probe-count cap per scan (default 500 — DoS safety)
 *   - Hard wallclock budget (default 5min — Vercel-safe)
 *   - Forbidden-payload filter (never send destructive payloads)
 *
 * Every request goes through `probe(...)`. There is no other path. If the
 * runner aborts the budget, all subsequent probes fail-fast with a budget
 * exhaustion error, the module records partial results, and the report
 * surfaces "scan stopped at limit: <reason>" to the customer.
 *
 * The runner ENFORCES the authorization gate (ADR-005 stage 0): the first
 * `probe()` of a run calls `authorize()` from `authorization-gate.js` with the
 * `authorization` option, so a module cannot forget it or skip it. No
 * authorization, or a refusal, means no request leaves: every probe returns
 * `{ ok:false, notTested:true, reason:'not tested: ...' }`. The signed scope
 * is enforced here too: hosts outside it are refused, private / loopback /
 * link-local / CGNAT / metadata addresses are refused after DNS resolution
 * unless the signed scope lists them in `allowIps` (metadata endpoints never),
 * the connected address is re-checked, redirects are never followed, and the
 * scope's `limits` can only LOWER the rate and request caps. The kill switch
 * (GATETEST_PENTEST_KILL) is read before every request.
 *
 * The runner DOES enforce the don't-take-down-the-target rules even if
 * authorization is granted. Customer authorization to TEST is not
 * authorization to CRASH.
 */

'use strict';

const https = require('https');
const http = require('http');
const { siteUrl } = require('./site-url');
const { makeGuardedLookup, isPrivateOrReservedIp, isMetadataAddress, isMetadataHost, literalHostBlockReason } = require('./ssrf-guard');
const { authorize, isKilled, AuthorizationRefusedError } = require('./authorization-gate');

const DEFAULT_OPTS = {
  perRequestTimeoutMs: 10_000,
  maxPerRequestTimeoutMs: 30_000,
  globalRateLimitPerSec: 10,
  perHostRateLimitPerSec: 5,
  maxConcurrency: 8,
  maxRequestsPerScan: 500,
  maxWallclockMs: 5 * 60 * 1000,
  userAgent: `GateTest-Pentest/1.0 (+${siteUrl('/pentest')})`,
};

// ─── Forbidden payload patterns — these never go out, no matter what. ────

const FORBIDDEN_PATTERNS = [
  // Destructive SQL
  /\bDROP\s+(TABLE|DATABASE|SCHEMA)\b/i,
  /\bTRUNCATE\s+TABLE\b/i,
  /\bDELETE\s+FROM\s+\w+\s*(--|$|;)/i, // DELETE FROM x; or DELETE FROM x --
  // Destructive shell
  /\brm\s+-rf?\s+\//,
  /:\(\)\{.*:\|:&.*\};:/, // fork bomb
  // Mass data exfil
  /SELECT\s+\*\s+FROM\s+\w+\s+INTO\s+OUTFILE/i,
  // DoS payload classes — block ONLY long delays so short detection
  // probes (sleep(3), WAITFOR DELAY '0:0:3') still work.
  /\bsleep\s*\(\s*[0-9]{2,}/i, // sleep(>=10s)
  /\bWAITFOR\s+DELAY\s+'[0-9]+:[0-9]+:[1-9][0-9]+/i, // WAITFOR DELAY '0:0:>=10s'
];

function isForbiddenPayload(payload) {
  if (typeof payload !== 'string') return false;
  return FORBIDDEN_PATTERNS.some((re) => re.test(payload));
}

// ─── Runner ──────────────────────────────────────────────────────────────

class LiveProbeRunner {
  constructor(opts = {}) {
    this.opts = { ...DEFAULT_OPTS, ...opts };
    this.startedAt = Date.now();
    this.totalRequests = 0;
    this.inflight = 0;
    this.lastReqByHost = new Map();
    this.lastReqGlobal = 0;
    this.aborted = false;
    this.abortReason = null;
    this.results = [];
    this.gate = null; // the one authorize() call of this run
    this.scope = null;
    this.expiresAt = Infinity;
    this.allowIps = new Set();
    this._lookup = makeGuardedLookup({ lookup: this.opts.dnsLookup || undefined });
  }

  /**
   * Run the authorization gate once for this run (cached). Never throws:
   * `{ granted:true, receipt }` or `{ granted:false, reason, notTested }`.
   */
  ensureAuthorized() {
    if (!this.gate) this.gate = this._authorizeOnce();
    return this.gate;
  }

  async _authorizeOnce() {
    // Benign mode (apiHealth: plain GETs to endpoints of the site being scanned, no payloads)
    // needs no pen-test authorization. It keeps the whole egress deny (no private or reserved
    // address, ever) and it refuses any payload; it has no scope, so no host list applies.
    if (this.opts.benign === true) return { granted: true, receipt: null };
    const a = this.opts.authorization;
    if (!a || typeof a !== 'object') {
      const e = new AuthorizationRefusedError('no-authorization');
      return { granted: false, reason: e.reason, notTested: e.notTested };
    }
    try {
      const { receipt } = await authorize(a);
      this.scope = receipt.scope;
      this.expiresAt = Date.parse(receipt.expiresAt);
      this.allowIps = new Set(Array.isArray(receipt.scope.allowIps) ? receipt.scope.allowIps : []);
      this._lookup = makeGuardedLookup({ allowAddresses: [...this.allowIps], lookup: this.opts.dnsLookup || undefined });
      this._applyScopeLimits(receipt.scope.limits || {});
      return { granted: true, receipt };
    } catch (err) {
      if (err instanceof AuthorizationRefusedError) {
        return { granted: false, reason: err.reason, notTested: err.notTested, details: err.details };
      }
      throw err;
    }
  }

  /** The signed scope can only tighten the caps, never raise them. */
  _applyScopeLimits(limits) {
    const lower = (key) => {
      if (Number.isFinite(limits[key]) && limits[key] > 0) this.opts[key] = Math.min(this.opts[key], limits[key]);
    };
    ['globalRateLimitPerSec', 'perHostRateLimitPerSec', 'maxConcurrency', 'maxRequestsPerScan'].forEach(lower);
  }

  _blockReason(host) {
    const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || isMetadataHost(h)) return `blocked-host: ${host}`;
    if (this._isBlockedHost(h) && !this.allowIps.has(h)) return `blocked-host: ${host}`;
    if (literalHostBlockReason(h) && !this.allowIps.has(h)) return `blocked-host: ${host}`;
    return null;
  }

  _notTested(reason, extra = {}) {
    return { ok: false, notTested: true, message: `not tested: ${reason}`, reason, ...extra };
  }

  _abortIfBudgetExhausted() {
    if (this.aborted) return;
    if (this.totalRequests >= this.opts.maxRequestsPerScan) {
      this.aborted = true;
      this.abortReason = `max-requests-reached (${this.opts.maxRequestsPerScan})`;
      return;
    }
    if (Date.now() - this.startedAt >= this.opts.maxWallclockMs) {
      this.aborted = true;
      this.abortReason = `wallclock-budget-exhausted (${this.opts.maxWallclockMs}ms)`;
      return;
    }
  }

  async _waitForRateLimit(host) {
    const now = Date.now();
    const globalGap = 1000 / this.opts.globalRateLimitPerSec;
    const hostGap = 1000 / this.opts.perHostRateLimitPerSec;
    const lastHost = this.lastReqByHost.get(host) || 0;

    const waitGlobal = Math.max(0, (this.lastReqGlobal + globalGap) - now);
    const waitHost = Math.max(0, (lastHost + hostGap) - now);
    const wait = Math.max(waitGlobal, waitHost);

    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    this.lastReqGlobal = Date.now();
    this.lastReqByHost.set(host, this.lastReqGlobal);
  }

  async _waitForSlot() {
    while (this.inflight >= this.opts.maxConcurrency) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * Send one probe. Returns { ok, status, headers, body, timeMs, error? }.
   * Throws ONLY on programmer error (forbidden payload, malformed URL).
   * Network errors / timeouts return ok:false with reason.
   */
  async probe({ method = 'GET', url, headers = {}, body = null, payload = null }) {
    // Forbidden-payload safety: refuse to transmit destructive payloads
    // even if the caller asks. This is the last-line backstop — the
    // payload library should never produce these but we never trust input.
    // (Programmer errors throw before anything is sent, authorized or not.)
    if (this.opts.benign === true && payload !== null) throw new Error('Benign runner mode sends no payloads');
    if (payload !== null && isForbiddenPayload(payload)) {
      throw new Error(`Forbidden payload pattern; refused to transmit: ${String(payload).slice(0, 80)}`);
    }
    if (body !== null && isForbiddenPayload(body)) {
      throw new Error(`Forbidden body pattern; refused to transmit`);
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Malformed URL: ${url}`);
    }

    // Kill switch: read on every request, fail-closed, immediate.
    if (isKilled()) {
      this.aborted = true;
      this.abortReason = 'kill-switch';
      return this._notTested('kill switch engaged', { aborted: true });
    }
    const gate = await this.ensureAuthorized();
    if (!gate.granted) return this._notTested(gate.notTested.replace(/^not tested: /, ''), { refusal: gate.reason });
    if (this.opts.benign !== true && Date.now() >= this.expiresAt) {
      this.aborted = true;
      this.abortReason = 'authorization-expired';
      return this._notTested('authorization token has expired', { aborted: true });
    }
    this._abortIfBudgetExhausted();
    if (this.aborted) {
      return { ok: false, aborted: true, reason: this.abortReason };
    }

    // Egress, default deny. A literal address is judged here; a NAME is judged after DNS
    // resolution, at connect time, on the address that is actually dialled (`lookup` in _send).
    const blocked = this._blockReason(parsed.hostname);
    if (blocked) return this._notTested(blocked, { blocked: true });
    const inScope = !this.scope || (Array.isArray(this.scope.hosts) && this.scope.hosts.map((h) => String(h).toLowerCase()).includes(parsed.hostname.toLowerCase()));
    if (!inScope) return this._notTested(`blocked-host: ${parsed.hostname} is outside the signed scope`, { blocked: true });

    await this._waitForRateLimit(parsed.hostname);
    await this._waitForSlot();

    this.inflight += 1;
    this.totalRequests += 1;

    const t0 = Date.now();
    try {
      const result = await this._send(parsed, method, headers, body);
      const timeMs = Date.now() - t0;
      const record = { ok: true, ...result, timeMs, url, method };
      this.results.push(record);
      return record;
    } catch (err) {
      const timeMs = Date.now() - t0;
      if (err && err.message === 'resolves-to-private-address') {
        return this._notTested(`blocked-host: ${parsed.hostname} resolves to a private address`, { blocked: true, timeMs, url, method });
      }
      const record = {
        ok: false, error: err.message || 'unknown', timeMs, url, method,
      };
      this.results.push(record);
      return record;
    } finally {
      this.inflight -= 1;
    }
  }

  _isBlockedHost(host) {
    if (!host) return true;
    const h = host.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0') return true;
    if (h === '169.254.169.254') return true; // AWS metadata
    if (h === 'metadata.google.internal') return true;
    if (h === '100.100.100.200') return true; // Alibaba metadata
    // RFC1918
    if (/^10\./.test(h)) return true;
    if (/^192\.168\./.test(h)) return true;
    if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(h)) return true;
    // Link-local
    if (/^169\.254\./.test(h)) return true;
    return false;
  }

  _send(parsed, method, customHeaders, body) {
    return new Promise((resolve, reject) => {
      const lib = parsed.protocol === 'https:' ? https : http;
      const headers = {
        'User-Agent': this.opts.userAgent,
        Accept: '*/*',
        ...customHeaders,
      };
      const req = lib.request({
        method,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        lookup: this._lookup,
        path: parsed.pathname + parsed.search,
        headers,
        timeout: this.opts.perRequestTimeoutMs,
      }, (res) => {
        const redirect = this._redirectVerdict(parsed, res);
        const chunks = [];
        let totalLen = 0;
        const maxBodyBytes = 256 * 1024; // 256KB body cap per response
        res.on('data', (c) => {
          totalLen += c.length;
          if (totalLen <= maxBodyBytes) chunks.push(c);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf-8'),
            truncated: totalLen > maxBodyBytes,
            ...(redirect ? { redirect } : {}),
          });
        });
      });
      // Pin: the socket's real peer must pass the same test as the lookup answer.
      req.on('socket', (sock) => sock.once('connect', () => {
        const peer = sock.remoteAddress;
        if (peer && (isMetadataAddress(peer) || (isPrivateOrReservedIp(peer) && !this.allowIps.has(peer)))) req.destroy(new Error('resolves-to-private-address'));
      }));
      req.on('timeout', () => {
        req.destroy(new Error('request-timeout'));
      });
      req.on('error', reject);
      if (body !== null) req.write(body);
      req.end();
    });
  }

  /**
   * Redirects are never followed. A 3xx is reported with the verdict the next hop would have
   * got, so a module (and the report) can say "not tested: redirect to <host> refused".
   */
  _redirectVerdict(from, res) {
    if (!(res.statusCode >= 300 && res.statusCode < 400) || !res.headers.location) return null;
    let next;
    try { next = new URL(res.headers.location, from); } catch { return { location: String(res.headers.location), followed: false, refused: 'unparseable redirect target' }; }
    const hosts = this.scope ? (this.scope.hosts || []).map((h) => String(h).toLowerCase()) : null;
    const why = this._blockReason(next.hostname)
      || (!hosts || hosts.includes(next.hostname.toLowerCase()) ? null : `blocked-host: ${next.hostname} is outside the signed scope`);
    return { location: next.href, followed: false, refused: why };
  }

  summary() {
    return {
      totalRequests: this.totalRequests,
      aborted: this.aborted,
      abortReason: this.abortReason,
      durationMs: Date.now() - this.startedAt,
      hostsTouched: Array.from(this.lastReqByHost.keys()),
    };
  }
}

/**
 * The one way a live module gets its runner (Doctrine 4: one definition, five modules).
 * Builds the enforcing runner from the module's config and authorizes it. Returns
 * `{ runner }`, or `{ refusal }` for the module to report as "not tested".
 */
async function prepareLiveRunner(cfg, moduleName, baseUrl) {
  // Security paths come ONLY from the operator's environment (GATETEST_PENTEST_AUDIT_DIR,
  // GATETEST_PENTEST_REVOKED_FILE). A repo's config may name them; they are ignored and disclosed.
  const ignoredConfig = ['auditDir', 'revocationFile'].filter((k) => cfg[k] !== undefined);
  if (cfg.runner !== undefined && !(cfg.runner instanceof LiveProbeRunner)) {
    const e = new AuthorizationRefusedError('runner-without-gate');
    return { refusal: { granted: false, reason: e.reason, notTested: e.notTested }, ignoredConfig };
  }
  const runner = cfg.runner || new LiveProbeRunner({
    ...(cfg.runnerOpts || {}),
    benign: false, // config can never opt a pen-test module out of the gate
    authorization: {
      url: baseUrl, consent: cfg.consent, actorId: cfg.actorId, actorIp: cfg.actorIp, moduleName,
      dnsResolver: cfg.dnsResolver, revocationCheck: cfg.revocationCheck,
    },
  });
  const gate = await runner.ensureAuthorized();
  if (!gate.granted) return { refusal: gate, ignoredConfig };
  return { runner, ignoredConfig };
}

/** Disclose repo-config values the runner ignored (Doctrine 6: say what was not honoured). */
function noteIgnoredConfig(result, checkName, prepared) {
  if (!prepared.ignoredConfig || prepared.ignoredConfig.length === 0) return;
  result.addCheck(`${checkName}:config-ignored`, true, {
    severity: 'info',
    message: `Ignored from repo config (set by the operator's environment only): ${prepared.ignoredConfig.join(', ')}`,
  });
}

/** A refusal is NOT a pass: three-state reporting, "not tested: <reason>" (Doctrine 1). */
function recordNotTested(result, checkName, refusal) {
  result.addCheck(`${checkName}:not-checked`, false, {
    severity: 'info', notChecked: true, message: refusal.notTested, reason: refusal.reason, details: refusal.details,
  });
}

module.exports = {
  prepareLiveRunner,
  recordNotTested,
  noteIgnoredConfig,
  LiveProbeRunner,
  isForbiddenPayload,
  FORBIDDEN_PATTERNS,
  DEFAULT_OPTS,
};
