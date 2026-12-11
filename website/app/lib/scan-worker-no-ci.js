'use strict';

/**
 * GT-C.34: the production factory for runWorkerTick's `noCiTestRun` dependency.
 * The tick route passes makeNoCiTestRun(...) so the no-CI microVM test run
 * (no-ci-test-run-wiring.js) is live. Every missing prerequisite surfaces as a
 * NOT CHECKED line with its reason from the wiring; nothing here fakes a pass:
 *   - no broker URL/token     -> broker is omitted ("no microVM broker configured")
 *   - no compute tier env     -> "no compute tier configured"
 *   - no snapshot provider    -> the job spec is rejected: NOT CHECKED
 *   - non-GitHub host / no token -> file listing fails: NOT CHECKED
 */

const crypto = require('crypto');
const { runNoCiTestRun } = require('./no-ci-test-run-wiring');
const { resolveBrokerConfig, signDigest } = require('../../../src/core/compute-dispatch');
const { walkGithubTree } = require('./github-tree-walker');

const BROKER_TIMEOUT_MS = 20 * 60 * 1000;

function signatureOk(token, reply) {
  const sig = reply && reply.signature;
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/i.test(sig) || typeof (reply && reply.outputDigestSha256) !== 'string') return false;
  return crypto.timingSafeEqual(Buffer.from(signDigest(token, reply.outputDigestSha256), 'hex'), Buffer.from(sig, 'hex'));
}

/** A broker that POSTs the already-built job spec; null when the broker env is not configured. */
function makeBroker(env, fetchImpl) {
  const cfg = resolveBrokerConfig(env);
  if (!cfg.configured) return null;
  return {
    async dispatch(spec, ctx) {
      const res = await fetchImpl(cfg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
        body: JSON.stringify({ spec, command: ctx && ctx.command }),
        signal: AbortSignal.timeout(BROKER_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`broker answered HTTP ${res.status}`);
      const reply = await res.json();
      if (!signatureOk(cfg.token, reply)) throw new Error('broker result signature missing or invalid');
      return reply;
    },
  };
}

async function fetchPackageJson(owner, repo, sha, token, fetchImpl) {
  const res = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/contents/package.json?ref=${encodeURIComponent(sha)}`, {
    headers: { accept: 'application/vnd.github.raw+json', authorization: `Bearer ${token}`, 'user-agent': 'gatetest-worker' },
  });
  return res.ok ? res.text() : '';
}

/**
 * makeNoCiTestRun({ env, sql, getHost, resolveToken, fetchImpl, walkTree }) -> (input) => runNoCiTestRun result
 * getHost() names the claimed job's host; resolveToken(owner, repo) -> token | null.
 */
function makeNoCiTestRun(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  const fetchImpl = o.fetchImpl || globalThis.fetch;
  const walk = o.walkTree || walkGithubTree;
  return async function noCiTestRun(input) {
    const pkg = { text: '' };
    const deps = {
      listFiles: async (repository, sha) => {
        const host = typeof o.getHost === 'function' ? o.getHost() : 'github';
        if (host && host !== 'github') throw new Error(`file listing is implemented for github only, not ${host}`);
        const [owner, repo] = String(repository || '').split('/');
        const token = owner && repo && typeof o.resolveToken === 'function' ? await o.resolveToken(owner, repo) : null;
        if (!token) throw new Error('no repository token available');
        const tree = await walk({ owner, repo, ref: sha, token, fetchImpl });
        if (tree.truncated) throw new Error('repository file list truncated');
        if (tree.paths.includes('package.json')) pkg.text = await fetchPackageJson(owner, repo, sha, token, fetchImpl);
        return tree.paths;
      },
      readFile: () => pkg.text,
      broker: makeBroker(env, fetchImpl) || undefined,
      recordLedger: o.sql && typeof o.sql.query === 'function' ? (q) => o.sql.query(q.text, q.values) : undefined,
    };
    return runNoCiTestRun({ ...input, env }, deps);
  };
}

module.exports = { makeNoCiTestRun, makeBroker };
