'use strict';

/**
 * Lifecycle rules — what happens to a running resource, and to the owner's
 * account state, outside the request that created it. Built against Tallrig's
 * bug corpus (scored by scripts/cross-test-score.js):
 *
 *   delete-without-teardown   a delete handler for an entity that runs
 *                             something (project, app, deployment, service,
 *                             worker, container, instance) whose only effect is
 *                             a DB DELETE — the process keeps running and the
 *                             dashboard says it is gone (TALLRIG-2026-029)
 *   stop-keeps-claim          the inverse: a handler stops the process
 *                             (`/undeploy`, `undeploy(`, `stopApp(`) and never
 *                             releases the port/host its row still claims, so
 *                             the router keeps sending traffic there and the
 *                             allocator hands it to the next tenant
 *                             (TALLRIG-2026-048)
 *   job-ignores-account-state a background job (tick / worker / queue consumer
 *                             / build runner) that picks up owned work and acts
 *                             on it without reading the owner's account state —
 *                             a suspension that lands while work waits never
 *                             stops it (TALLRIG-2026-023, -047)
 *
 * Warnings, on masked source. Pure: (relPath, content) → findings. Control
 * pairs in tests/lifecycle-rules.test.js.
 */

const { maskSource } = require('./source-strip');
const { identTokens, hasOwnerStateTokens } = require('./account-state-rules');

const RUNNING_TABLE = '(?:projects?|apps?|applications?|deployments?|services?|workers?|containers?|instances?|sites?|functions?|machines?|servers?)';
const TEARDOWN_RE = /\b(?:undeploy\w*|Undeploy\w*|teardown\w*|Teardown\w*|stop\w*|Stop\w*|kill\w*|terminate\w*|destroy\w*|deprovision\w*|Deprovision\w*|shutdown\w*|removeRoute\w*|deleteRoute\w*)\s*\(|["'`]\/(?:undeploy|stop|destroy|teardown)\b/;
// A claim word as a token or a camelCase segment — never inside `export` / `import` / `report`.
const CLAIM_RELEASE_RE = /\b(?:ports?|hostnames?|sockets?)\b|[a-z](?:Ports?|Hostnames?|Sockets?)(?:[A-Z_]|\b)|\b(?:release|Release|clearClaim|freeClaim)\w*/;
const OWNER_STATE_RE = /\b(?:suspend\w*|Suspend\w*|SUSPEND\w*|removed\w*|Removed\w*|REMOVED\w*|eligib\w*|Eligib\w*|\w*(?:ACTIVE|Active)\w*|accountBlock\w*|accountState\w*|ownerState\w*|blocked\w*|Blocked\w*|offboard\w*|Offboard\w*|disabled\w*|banned\w*)\b/;
const JOB_PATH_RE = /(?:^|\/)(?:jobs?|workers?|queues?|cron|schedul\w*|automation|tasks?|consumers?|runners?)(?:\/|\.[jt]sx?$)|(?:scheduler|worker|runner|consumer|cron|queue)[^/]*\.[jt]sx?$/i;
const JOB_FN_RE = /\b(?:async\s+)?function\s+(\w*(?:Tick|tick|Worker|worker|Consumer|consumer|Cron|cron|runBuild|runJob|processJob|processQueue|drain\w*|handleJob)\w*)\s*\(/;

/**
 * [{ start, end, head }] for each function / procedure body in `masked`.
 * `methods` also opens class / object methods (`async tick() {`); `fragment:
 * false` drops the whole-file body (a loader and a sender then stay apart).
 */
const METHOD_OPEN_RE = /^\s*(?:(?:public|private|protected|static|async)\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|function\b|return\b)[A-Za-z_$][\w$]*\s*\([^)]*\)\s*(?::[^{]*)?\{\s*$/;
function bodies(masked, { methods = false, fragment = true } = {}) {
  const out = [];
  const OPEN_RE = /\b(?:async\s+)?function\b[^(]*\(|\.mutation\s*\(\s*async\b|(?<![\w$])\$*[A-Za-z_][\w$]*\s*:\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{|\bconst\s+[A-Za-z_$][\w$]*\s*=\s*async\b/;
  for (let i = 0; i < masked.length; i += 1) {
    if (!OPEN_RE.test(masked[i]) && !(methods && METHOD_OPEN_RE.test(masked[i]))) continue;
    let depth = 0;
    let seen = false;
    for (let k = i; k < Math.min(masked.length, i + 200); k += 1) {
      for (const ch of masked[k]) {
        if (ch === '{') { depth += 1; seen = true; } else if (ch === '}') depth -= 1;
      }
      if (seen && depth <= 0) { out.push({ start: i, end: k, head: masked.slice(Math.max(0, i - 4), i + 1).join('\n') }); break; }
    }
  }
  // A fragment with no opener (a corpus snippet, a handler body) is one body.
  if (fragment || out.length === 0) out.push({ start: 0, end: masked.length - 1, head: masked.slice(0, 4).join('\n') });
  return out;
}

/** The name a function body opens under, from its opening line. */
function bodyName(openLine) {
  const m = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=|^\s*(?:(?:export|public|private|protected|static|async)\s+)*([A-Za-z_$][\w$]*)\s*[(:]/.exec(openLine);
  return m ? (m[1] || m[2] || m[3] || '') : '';
}

/** Names called in `text` (`name(` and `obj.name(`), declarations of the body itself excluded by the caller. */
function calledNames(text) {
  return new Set([...text.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
}

function deleteWithoutTeardown(relPath, masked) {
  const findings = [];
  const delRe = new RegExp(`\\.delete\\(\\s*(${RUNNING_TABLE})\\s*\\)`);
  const seen = new Set();
  for (const { start, end, head } of bodies(masked)) {
    if (!/\bdelete\w*\s*[:=(]|\bremove\w*\s*[:=(]|\bdestroy\w*\s*[:=(]/i.test(head)) continue;
    const body = masked.slice(start, end + 1);
    const at = body.findIndex((l) => delRe.test(l));
    if (at < 0) continue;
    // Masking blanks string contents; a `"/undeploy"` route is read raw.
    if (TEARDOWN_RE.test(body.join('\n')) || TEARDOWN_RE.test(masked.raw.slice(start, end + 1).join('\n'))) continue;
    const line = start + at + 1;
    if (seen.has(line)) continue;
    seen.add(line);
    const table = body[at].match(delRe)[1];
    findings.push({
      rule: 'delete-without-teardown',
      line,
      severity: 'warning',
      message: `${relPath}:${line} deletes the \`${table}\` row with no teardown before it — whatever it was running (process, port, route) keeps running, and the caller is told it is gone`,
      suggestion: 'Stop the running resource first (undeploy / stop, confirmed from the runtime, not from our own 200), then delete the row; refuse the delete if the stop is not proven.',
    });
  }
  return findings;
}

// The stop is a CALL that is awaited, returned or a statement, never a
// declaration (`async stopContainer(name) {`) and never a factory whose result
// is bound (`const stopper = stopAppAdapter(opts)`): a primitive or a builder
// stops nothing for a tenant.
const STOP_IDENT_RE = /\b((?:undeploy|stopApp|stopProcess|killProcess|stopContainer|undeployApp)\w*)\s*\(/g;
function identStopCall(line) {
  const hit = identStopMatch(line);
  return hit;
}
/** null, or { args } — whether the stop call is handed anything (a tenant's app id) */
function identStopMatch(line) {
  for (const m of line.matchAll(STOP_IDENT_RE)) {
    const before = line.slice(0, m.index).replace(/(?:[\w$]+\??\.)+$/, '');
    if (/\bfunction\s*\*?\s*$/.test(before)) continue;
    const afterCall = line.slice(m.index + m[0].length);
    if (/^\s*(?:(?:public|private|protected|static|async)\s+)*$/.test(before) && /^[^)]*\)\s*(?::[^{;]*)?\{\s*$/.test(afterCall)) continue;
    if (before.trim() === '' || /(?:\bawait|\breturn|\bvoid|[;{}]|=>)\s*$/.test(before)) return { args: !/^\s*\)/.test(afterCall) };
  }
  return null;
}
const TIMER_CLEAR_RE = /\b(?:clearInterval|clearTimeout)\s*\(/;
/** Same-file functions whose body releases a claim. */
function releasingFunctions(masked, methodBodies = bodies(masked, { methods: true, fragment: false })) {
  const names = new Set();
  for (const { start, end } of methodBodies) {
    const name = bodyName(masked[start]);
    if (name && CLAIM_RELEASE_RE.test(masked.slice(start + 1, end + 1).join('\n'))) names.add(name);
  }
  return names;
}

function stopKeepsClaim(relPath, masked, methodBodies = bodies(masked, { methods: true, fragment: false })) {
  const findings = [];
  const seen = new Set();
  let releasers = null;
  for (const { start, end } of methodBodies) {
    const body = masked.slice(start, end + 1);
    const raw = masked.raw.slice(start, end + 1);
    // A route literal (`"/undeploy"`) is read raw; a callee name on the masked line.
    let stop = null;
    const at = body.findIndex((l, j) => {
      if (l.trim() === '') return false;
      if (/["'`]\/undeploy\b/.test(raw[j]) && /["'`]/.test(l)) { stop = { args: true }; return true; }
      stop = identStopCall(l);
      return !!stop;
    });
    if (at < 0) continue;
    const text = body.join('\n');
    // A release must be CALLED here (or by a same-file function called here);
    // a release defined elsewhere in the file proves nothing about this path.
    // Clearing a timer excuses only a stop that is handed no tenant argument.
    if (CLAIM_RELEASE_RE.test(text) || (TIMER_CLEAR_RE.test(text) && !stop.args)) continue;
    // The handler hands the release to a same-file function that performs it.
    if (!releasers) releasers = releasingFunctions(masked, methodBodies);
    if ([...calledNames(text)].some((n) => releasers.has(n))) continue;
    const line = start + at + 1;
    if (seen.has(line)) continue;
    seen.add(line);
    findings.push({
      rule: 'stop-keeps-claim',
      line,
      severity: 'warning',
      message: `${relPath}:${line} stops a running app but never releases the port / host its row still claims — the router keeps sending that tenant's traffic there, and the allocator can hand the port to the next deploy`,
      suggestion: 'Release every claim the stopped resource held (port, hostname, socket) in the same handler, and read it back; a stop is not done while a row still points at the resource.',
    });
  }
  return findings;
}

// A job acts for an account when it performs a side effect: a write, a
// network call, or a call whose name leads with an effect verb. A loader, a
// count, a cache-key builder and an option builder do none of these.
const EFFECT_VERBS = new Set(['send', 'deploy', 'provision', 'spawn', 'exec', 'execute', 'start', 'restart', 'stop', 'kill', 'charge', 'bill', 'notify', 'email', 'mail', 'sms', 'publish', 'dispatch', 'invoke', 'trigger', 'enqueue', 'run', 'deliver', 'post', 'fire', 'launch', 'sync', 'process', 'delete', 'remove', 'update', 'insert', 'write', 'upsert', 'create']);
const DB_WRITE_RE = /\.(?:insert|update|delete|upsert)\s*\(|\bfetch\s*\(/;
function performsEffect(names, text) {
  if (DB_WRITE_RE.test(text)) return true;
  return [...names].some((n) => EFFECT_VERBS.has(identTokens(n)[0]));
}
/** Same-file functions that read the owner's state (the account-state call path). */
function stateReadingFunctions(masked, methodBodies = bodies(masked, { methods: true, fragment: false })) {
  const names = new Set();
  for (const { start, end } of methodBodies) {
    const name = bodyName(masked[start]);
    const text = masked.slice(start, end + 1).join('\n');
    if (name && (OWNER_STATE_RE.test(text) || hasOwnerStateTokens(text))) names.add(name);
  }
  return names;
}

function jobIgnoresAccountState(relPath, masked, methodBodies = bodies(masked, { methods: true, fragment: false })) {
  const findings = [];
  const pathIsJob = JOB_PATH_RE.test(relPath);
  const seen = new Set();
  let stateReaders = null;
  for (const { start, end, head } of methodBodies) {
    const fn = (head.match(JOB_FN_RE) || [])[1];
    if (!fn && !pathIsJob) continue;
    const name = bodyName(masked[start]);
    const body = masked.slice(start, end + 1);
    const text = body.join('\n');
    // Owned work being picked up: a queued/pending/scheduled select, or the
    // owning project / tenant loaded for a job.
    const pick = body.findIndex((l) => /\beq\(\s*[\w$.]+\.status\s*,\s*["'`]\s*["'`]\s*\)|\bscheduledAt\b|\bloadProject\s*\(|\bload(?:Owner|Tenant|Account)\w*\s*\(|\.projectId\b/.test(l));
    if (pick < 0) continue;
    if (!fn && !/\b(?:select|from|loadProject)\b/.test(text)) continue;
    const called = calledNames(body.slice(1).join('\n'));
    called.delete(name);
    if (!performsEffect(called, text)) continue;
    if (OWNER_STATE_RE.test(text) || hasOwnerStateTokens(text)) continue;
    if (!stateReaders) stateReaders = stateReadingFunctions(masked, methodBodies);
    if ([...called].some((n) => stateReaders.has(n))) continue;
    const line = start + pick + 1;
    if (seen.has(line)) continue;
    seen.add(line);
    findings.push({
      rule: 'job-ignores-account-state',
      line,
      severity: 'warning',
      message: `${relPath}:${line} a background job picks up owned work and acts on it without reading the owner's account state — a suspension or removal that lands while the work waits never stops it`,
      suggestion: 'Check the owner (user / tenant) in the consumer, between dequeue and the side effect, through the same shared eligibility predicate the request path uses — fail closed.',
    });
  }
  return findings.slice(0, 1);
}

function scanLifecycle(relPath, content) {
  const masked = maskSource(String(content), relPath).split(/\r?\n/);
  masked.raw = String(content).split(/\r?\n/);
  const methodBodies = bodies(masked, { methods: true, fragment: false });
  return [
    ...deleteWithoutTeardown(relPath, masked),
    ...stopKeepsClaim(relPath, masked, methodBodies),
    ...jobIgnoresAccountState(relPath, masked, methodBodies),
  ];
}

module.exports = { scanLifecycle, deleteWithoutTeardown, stopKeepsClaim, jobIgnoresAccountState };
