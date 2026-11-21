/**
 * Empire Smoke Scanner
 *
 * Fast cross-product smoke probes over Craig's three live deployments
 * (platform hosts from website/app/lib/platform-config.js — Tallrig today):
 *   - tallrig.com homepage          (200 + body says the platform's name)
 *   - api.tallrig.com /api/health   (status:"ok")
 *   - tallrig platform-status       (healthy:true AND a real commit)
 *   - gluecron.com apex             (soft-skip on NXDOMAIN)
 *   - gluecron.com platform-status  (healthy:true)
 *   - gatetest platform-status      (healthy:true AND a real commit)
 *   - tallrig.com:443 TLS expiry    (warn <14d)
 *
 * The platform has been renamed twice (-> Vapron 2026-06-12, Vapron ->
 * Tallrig 2026-09-14). Its first domain is retired (Craig, 2026-10-07;
 * Tallrig's docs/CURRENT.md lists every retired name, vendored here as
 * config/retired-names.json); the Vapron names are a legacy alias, still
 * served from box B so existing links and integrations keep working. The
 * probes use the current names.
 *
 * REMOVED 2026-10-07: the legacy-domain redirect probe. It asserted the
 * first domain still 301'd to the platform's canonical host; that domain is
 * retired and no longer answers at all (measured 000 the same day), so the
 * probe could only ever be red. The dated measurements behind every earlier
 * change are in git history and docs/HISTORY.md.
 *
 * Why the keyword and health-shape rules below look the way they do: on
 * 2026-08-29 this file was found never to have run since it was written,
 * and three of its five probes could not have passed — hosts that no longer
 * resolved, a homepage keyword naming the previous brand, and a health probe
 * demanding `ok:true` from a platform that answers `{"status":"ok"}`. A probe
 * nobody runs is worse than no probe: it rots silently and you only discover
 * it the day you need it.
 *
 * `gatetest-status` and `platform-status` additionally assert the reported
 * commit is not "unknown"/empty: a deployment serving an unidentifiable
 * build is the KI #79 class (production silently stale) and a green
 * homepage hides it.
 *
 * GAP CLOSED 2026-10-08: the platform now serves /api/platform-status
 * (tallrig.com → 200, healthy:true, commit 7f3ec48; it was 404 through
 * 2026-10-07), so it is probed through the same contract as the other two,
 * at platform-config's platformStatusUrl(). Gluecron answers the contract
 * but reports version "dev" / commit "unknown" — that is KI #81, tracked
 * there, and NOT asserted here because a probe that fails on a known-open
 * issue is just noise.
 *
 * All probes run in parallel. A probe answering in over SLOW_MS (5s) is
 * downgraded to a warning; one that has not answered by DEFAULT_TIMEOUT_MS
 * (20s) is treated as down. "Up but slow" and "down" are different
 * operational facts and deliberately do not share a colour.
 * `runEmpireSmoke` returns a structured SmokeReport for dashboards or alerts.
 *
 * The `fetch` and DNS/TLS primitives are all injectable so tests can exercise
 * the aggregation logic without touching the network.
 */

const dnsPromises = require('dns').promises;
const tls = require('tls');
const { siteUrl } = require('../../src/core/site-url.js');

// A probe that has not answered in 20s is treated as DOWN. This is a hard
// ceiling, not a latency budget — see SLOW_MS.
const DEFAULT_TIMEOUT_MS = 20000;

// Above this, a probe that SUCCEEDED is downgraded to a warning. "Up but
// slow" and "down" are different operational facts and must not share a
// colour.
//
// Measured 2026-08-29, and the spread is the whole argument: the platform's
// 365KB homepage (then under its pre-rename name) took 1.5s / 9.2s / 19.8s from a New Zealand dev box, and
// ~300ms from a GitHub runner — the SAME page, the same minute. TTFB was
// 0.5-3.7s in both cases, so the server answers promptly and it is bulk
// transfer over one network path that drags.
//
// A 5s hard timeout therefore reported a perfectly healthy site as DOWN,
// depending only on where you probed from. Latency is a property of the
// path as much as the server, so it cannot be allowed to mean "outage" —
// and a monitor that cries wolf gets muted, after which it protects nobody.
const SLOW_MS = 5000;

const CERT_WARN_DAYS = 14;

// Platform hostnames and the brand keyword come from
// website/app/lib/platform-config.js — the platform has been renamed twice
// (now Tallrig); the probes follow an env change, not an edit here.
const platform = require('../../website/app/lib/platform-config');

const DEFAULT_URLS = {
  platformHome: `${platform.PLATFORM_SITE_URL}/`,
  platformApiHealth: `${platform.PLATFORM_API_URL}/api/health`,
  /** The word a healthy platform homepage must contain (its product name). */
  platformKeyword: platform.PLATFORM_NAME,
  /** The platform's /api/platform-status (TALLRIG_STATUS_URL overrides). */
  platformStatus: platform.platformStatusUrl(),
  // No legacy-domain redirect probe: the first domain is retired (Craig, 2026-10-07).
  gluecronApex: 'https://gluecron.com/',
  gluecronStatus: 'https://gluecron.com/api/platform-status',
  // Never a literal — the domain lives in exactly one place (Bible: THE DOMAIN).
  gatetestStatus: siteUrl('/api/platform-status'),
  /**
   * The platform's public status view, read only when its platform-status
   * says healthy:false, to tell "unverified" from "broken"
   * (see probePlatformStatus's `causesUrl`).
   */
  platformCauses: platform.platformStatusUrl().replace(/\/api\/platform-status$/, '/api/health/status'),
  certHost: platform.PLATFORM_HOST,
  certPort: 443,
};

/**
 * Run a promise-producing function with a timeout. Rejects with a labeled
 * error if the wrapped promise does not settle in time.
 */
function withTimeout(label, fn, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    Promise.resolve()
      .then(fn)
      .then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
  });
}

/**
 * Wrap a probe so it always resolves to a probe result object (pass/warn/fail
 * /skip) and records latency, regardless of how the underlying work settled.
 */
async function runProbe(name, fn, timeoutMs, slowMs = SLOW_MS) {
  const started = Date.now();
  try {
    const result = await withTimeout(name, fn, timeoutMs);
    const latency = Date.now() - started;

    // Up but slow is a warning, never a pass and never a failure.
    if (result.status === 'pass' && latency > slowMs) {
      return {
        name,
        status: 'warn',
        latency_ms: latency,
        detail: `${result.detail} (slow: ${latency}ms > ${slowMs}ms)`,
      };
    }

    return {
      name,
      status: result.status,
      latency_ms: latency,
      detail: result.detail,
    };
  } catch (err) {
    return {
      name,
      status: 'fail',
      latency_ms: Date.now() - started,
      detail: err && err.message ? err.message : 'unknown error',
    };
  }
}

/**
 * Probe: the platform homepage. Expect 200, HTTP/2, body mentioning the
 * platform's product name (PLATFORM_NAME — "Tallrig" today).
 *
 * The keyword is the point: a 200 from a parked page, a stray Caddy default,
 * or a misrouted vhost all look identical to a status-code-only check. And
 * the keyword must be the CURRENT name: tallrig.com's body has zero
 * occurrences of "vapron" (measured 2026-09-15), so the old literal would
 * have failed a healthy site exactly as the first brand name did in 2026-08.
 */
async function probePlatformHome(fetchFn, url, keyword = platform.PLATFORM_NAME) {
  const res = await fetchFn(url, { method: 'GET', redirect: 'follow' });
  if (!res || res.status !== 200) {
    return { status: 'fail', detail: `expected 200, got ${res && res.status}` };
  }

  const body = typeof res.text === 'function' ? await res.text() : '';
  const warnings = [];

  // httpVersion is non-standard but populated by several fetch shims; treat
  // missing as "unknown" rather than a hard failure.
  const httpVersion = res.httpVersion || (res.headers && typeof res.headers.get === 'function' && res.headers.get('x-http-version'));
  if (httpVersion && !/^2|^3/.test(String(httpVersion))) {
    warnings.push(`http version ${httpVersion} (expected h2/h3)`);
  }

  const keywordRe = new RegExp(String(keyword).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  if (!body || !keywordRe.test(body)) {
    return { status: 'fail', detail: `body missing "${keyword}" keyword` };
  }

  if (warnings.length > 0) {
    return { status: 'warn', detail: warnings.join('; ') };
  }
  return { status: 'pass', detail: 'home 200 + body ok' };
}

/**
 * Probe: an API health endpoint.
 *
 * Accepts BOTH shapes in use across the estate — the platform (Tallrig)
 * answers `{"status":"ok","checks":[...]}` while others answer `{"ok":true}`.
 * An earlier version demanded `ok:true` only, which failed the platform even
 * once pointed at the right host.
 *
 * When a `checks` array is present, a single failing check degrades to warn:
 * the service is answering, but something behind it is not.
 */
async function probeApiHealth(fetchFn, url) {
  const res = await fetchFn(url, { method: 'GET' });
  if (!res || res.status !== 200) {
    return { status: 'fail', detail: `expected 200, got ${res && res.status}` };
  }
  let payload;
  try {
    payload = typeof res.json === 'function' ? await res.json() : null;
  } catch (err) {
    return { status: 'fail', detail: `invalid JSON: ${err.message}` };
  }
  if (!payload) {
    return { status: 'fail', detail: 'empty health payload' };
  }

  const healthy = payload.ok === true || payload.status === 'ok' || payload.healthy === true;
  if (!healthy) {
    return { status: 'fail', detail: 'health payload not ok' };
  }

  if (Array.isArray(payload.checks)) {
    const failed = payload.checks.filter((c) => c && c.ok === false).map((c) => c.name || '?');
    if (failed.length > 0) {
      return { status: 'warn', detail: `subcheck(s) failing: ${failed.join(', ')}` };
    }
  }
  return { status: 'pass', detail: 'health ok' };
}

/**
 * Probe: gluecron.com apex. NXDOMAIN (DNS not yet configured) downgrades to
 * a "skip" with an info-level detail; other failures are hard fails.
 */
async function probeGluecronApex(fetchFn, resolveFn, url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return { status: 'fail', detail: `invalid url ${url}` };
  }

  try {
    await resolveFn(host);
  } catch (err) {
    if (err && (err.code === 'ENOTFOUND' || err.code === 'ENODATA')) {
      return { status: 'skip', detail: 'DNS not yet configured' };
    }
    return { status: 'fail', detail: `dns error: ${err && err.message}` };
  }

  const res = await fetchFn(url, { method: 'GET', redirect: 'follow' });
  if (res && res.status === 200) {
    return { status: 'pass', detail: 'apex 200' };
  }
  return { status: 'fail', detail: `apex status ${res && res.status}` };
}

/**
 * Read a platform's public status view (Tallrig's /api/health/status:
 * `{overall, checks, cause: [{name, status, summary}]}`) and return the names
 * of its causes when EVERY cause is `status: "unknown"` ("state unverified":
 * nothing was observed, nothing was observed broken). Anything else returns
 * null and the caller keeps its red: a degraded or down cause, an empty or
 * missing cause list, a non-200, unparseable JSON or a network error.
 *
 * Why (2026-11-17): Tallrig's platform-status sets healthy only when its
 * rollup is "ok", and its rollup turns any "unknown" service into
 * "degraded". With no STRIPE_SECRET_KEY set (pre-launch, owner-gated env),
 * stripe is "unknown", so tallrig.com said healthy:false while every check
 * it ran passed, and Estate Probe went red on 39 of its 40 schedule runs in
 * the 24 h to 2026-11-17 00:00Z. A red nobody can act on trains people to
 * ignore the job (see the CLI note below); an unverified state is yellow,
 * printed with its cause, and anything observed broken stays red.
 */
const CAUSES_MAX_AGE_MS = 3 * 60 * 1000;

async function onlyUnverifiedCauses(fetchFn, url) {
  let res;
  try {
    res = await fetchFn(url, { method: 'GET' });
  } catch {
    return null;
  }
  if (!res || res.status !== 200 || typeof res.json !== 'function') return null;
  let body;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  // A frozen monitor is not a verdict: platform-status also goes false when
  // the snapshot is older than 3 minutes (Tallrig SNAPSHOT_MAX_AGE_MS), and
  // the stale snapshot's causes say nothing about now. Same window here.
  const age = Date.now() - Date.parse(body && body.timestamp);
  if (!Number.isFinite(age) || Math.abs(age) > CAUSES_MAX_AGE_MS) return null;
  const causes = body && Array.isArray(body.cause) ? body.cause : [];
  if (causes.length === 0) return null;
  if (!causes.every((c) => c && c.status === 'unknown' && typeof c.name === 'string')) return null;
  return causes.map((c) => c.name);
}

/**
 * Probe: the shared /api/platform-status contract (docs/PLATFORM_STATUS.md).
 *
 * `requireCommit` additionally asserts the build identifies itself. A
 * deployment reporting commit "unknown" is the KI #79 failure — production
 * silently running something nobody can name — and a green homepage hides it
 * completely. Only asked of products known to populate the field.
 */
async function probePlatformStatus(fetchFn, url, { requireCommit = false, causesUrl = null } = {}) {
  const res = await fetchFn(url, { method: 'GET' });
  if (!res || res.status !== 200) {
    return { status: 'fail', detail: `expected 200, got ${res && res.status}` };
  }
  let payload;
  try {
    payload = typeof res.json === 'function' ? await res.json() : null;
  } catch (err) {
    return { status: 'fail', detail: `invalid JSON: ${err.message}` };
  }
  if (!payload) {
    return { status: 'fail', detail: 'empty status payload' };
  }
  // The contract says `healthy`. A TALLRIG_STATUS_URL override pointing at
  // the platform's /api/health/status says `overall` instead — read it, so
  // an override does not turn a healthy platform red.
  const usesOverall = typeof payload.healthy !== 'boolean' && typeof payload.overall === 'string';
  const healthy = usesOverall ? payload.overall === 'ok' : payload.healthy;
  if (healthy !== true) {
    // A red names its reason when the platform published one (GateTest's
    // website/app/api/platform-status/route.ts `healthReasons`; a platform
    // without the field is unchanged). A bare "healthy=false" sent
    // every repair issue (#22082 and its repeats) back to re-measure production.
    const reasons = Array.isArray(payload.healthReasons)
      ? payload.healthReasons.filter((r) => typeof r === 'string' && r.length > 0)
      : [];
    const base = usesOverall ? `overall=${payload.overall}` : `healthy=${payload.healthy}`;
    const detail = reasons.length > 0 ? `${base} (reasons: ${reasons.join(', ')})` : base;
    if (causesUrl) {
      const unverified = await onlyUnverifiedCauses(fetchFn, causesUrl);
      if (unverified) {
        return { status: 'warn', detail: `${detail}, but nothing observed broken: unverified ${unverified.join(', ')}` };
      }
    }
    return { status: 'fail', detail };
  }
  if (requireCommit) {
    const commit = String(payload.commit || '').trim();
    if (!commit || commit === 'unknown') {
      return { status: 'warn', detail: 'healthy but commit is "unknown" — cannot tell what is deployed' };
    }
    return { status: 'pass', detail: `healthy @ ${commit.slice(0, 8)}` };
  }
  return { status: 'pass', detail: 'healthy' };
}

/**
 * Probe: TLS certificate for host:port. Warn if notAfter is within
 * CERT_WARN_DAYS.
 */
async function probeCert(tlsConnectFn, host, port) {
  const cert = await tlsConnectFn(host, port);
  if (!cert || !cert.valid_to) {
    return { status: 'fail', detail: 'no cert presented' };
  }
  const notAfter = new Date(cert.valid_to);
  if (Number.isNaN(notAfter.getTime())) {
    return { status: 'fail', detail: `unparseable notAfter: ${cert.valid_to}` };
  }
  const msLeft = notAfter.getTime() - Date.now();
  const daysLeft = Math.floor(msLeft / (24 * 60 * 60 * 1000));
  if (daysLeft < 0) {
    return { status: 'fail', detail: `cert expired ${-daysLeft}d ago` };
  }
  if (daysLeft < CERT_WARN_DAYS) {
    return { status: 'warn', detail: `cert expires in ${daysLeft}d` };
  }
  return { status: 'pass', detail: `cert valid ${daysLeft}d` };
}

/**
 * Default TLS probe — opens a TLS socket and returns the peer certificate.
 */
function defaultTlsConnect(host, port) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host, port, servername: host, rejectUnauthorized: true },
      () => {
        const cert = socket.getPeerCertificate();
        socket.end();
        resolve(cert);
      }
    );
    socket.once('error', (err) => reject(err));
  });
}

/**
 * Roll up per-probe statuses into an overall empire status.
 *   - any fail     -> red
 *   - any warn     -> yellow
 *   - otherwise    -> green   (skips do not degrade status)
 */
function rollup(probes) {
  if (probes.some((p) => p.status === 'fail')) return 'red';
  if (probes.some((p) => p.status === 'warn')) return 'yellow';
  return 'green';
}

/**
 * Render a compact human-readable markdown summary table.
 */
function renderMarkdown(status, timestamp, probes) {
  const icon = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' };
  const lines = [
    `### Empire Smoke: ${status.toUpperCase()} (${timestamp})`,
    '',
    '| Probe | Status | Latency | Detail |',
    '| --- | --- | --- | --- |',
  ];
  for (const p of probes) {
    const detail = (p.detail || '').replace(/\|/g, '\\|');
    lines.push(`| ${p.name} | ${icon[p.status] || p.status} | ${p.latency_ms}ms | ${detail} |`);
  }
  return lines.join('\n');
}

/**
 * Run all empire smoke probes in parallel.
 *
 * @param {object} [opts]
 * @param {object} [opts.urls] Override target URLs/host (see DEFAULT_URLS).
 * @param {Function} [opts.fetch] Fetch implementation (defaults to global fetch).
 * @param {Function} [opts.resolve] DNS resolve (defaults to dns.promises.resolve).
 * @param {Function} [opts.tlsConnect] TLS cert fetcher (defaults to tls.connect).
 * @param {number} [opts.timeoutMs] Per-probe timeout (default 5000).
 * @returns {Promise<{status:string, timestamp:string, probes:Array, markdown:string}>}
 */
async function runEmpireSmoke(opts = {}) {
  const urls = Object.assign({}, DEFAULT_URLS, opts.urls || {});
  const fetchFn = opts.fetch || (typeof fetch === 'function' ? fetch : null);
  const resolveFn = opts.resolve || ((host) => dnsPromises.resolve(host));
  const tlsConnectFn = opts.tlsConnect || defaultTlsConnect;
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const slowMs = typeof opts.slowMs === 'number' ? opts.slowMs : SLOW_MS;

  if (!fetchFn) {
    throw new Error('runEmpireSmoke: no fetch implementation available (Node <18?). Pass opts.fetch.');
  }

  const timestamp = new Date().toISOString();

  const probes = await Promise.all([
    runProbe('platform-home', () => probePlatformHome(fetchFn, urls.platformHome, urls.platformKeyword), timeoutMs, slowMs),
    runProbe('platform-api-health', () => probeApiHealth(fetchFn, urls.platformApiHealth), timeoutMs, slowMs),
    runProbe('platform-status', () => probePlatformStatus(fetchFn, urls.platformStatus, { requireCommit: true, causesUrl: urls.platformCauses }), timeoutMs, slowMs),
    runProbe('gluecron-apex', () => probeGluecronApex(fetchFn, resolveFn, urls.gluecronApex), timeoutMs, slowMs),
    runProbe('gluecron-status', () => probePlatformStatus(fetchFn, urls.gluecronStatus), timeoutMs, slowMs),
    runProbe('gatetest-status', () => probePlatformStatus(fetchFn, urls.gatetestStatus, { requireCommit: true }), timeoutMs, slowMs),
    runProbe('cert-platform', () => probeCert(tlsConnectFn, urls.certHost, urls.certPort), timeoutMs, slowMs),
  ]);


  const status = rollup(probes);
  const markdown = renderMarkdown(status, timestamp, probes);

  return { status, timestamp, probes, markdown };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                  */
/*                                                                      */
/* Invoked by .github/workflows/empire-smoke.yml. Exit codes are the    */
/* alert channel:                                                       */
/*                                                                      */
/*   0  green, or yellow (a warning is surfaced, not paged)             */
/*   1  red — a probe failed, or the runner itself blew up              */
/*                                                                      */
/* Yellow exits 0 on purpose. A cert 13 days from expiry is real and    */
/* worth seeing, but failing every run for 13 consecutive days trains   */
/* everyone to ignore the job — and a monitor people ignore is worse    */
/* than no monitor. Pass --fail-on-warn when you want strictness.       */
/* ------------------------------------------------------------------ */

if (require.main === module) {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  const failOnWarn = argv.includes('--fail-on-warn');

  runEmpireSmoke()
    .then((report) => {
      process.stdout.write(
        (asJson ? JSON.stringify(report, null, 2) : report.markdown) + '\n'
      );
      const bad = report.status === 'red' || (failOnWarn && report.status === 'yellow');
      process.exit(bad ? 1 : 0);
    })
    .catch((err) => {
      process.stderr.write(`empire-smoke: ${(err && err.message) || 'unknown error'}\n`);
      process.exit(1);
    });
}

module.exports = {
  runEmpireSmoke,
  SLOW_MS,
  DEFAULT_TIMEOUT_MS,
  // exported for tests / downstream composition
  DEFAULT_URLS,
  rollup,
  renderMarkdown,
  probePlatformHome,
  probeApiHealth,
  probeGluecronApex,
  probePlatformStatus,
  probeCert,
};
