/**
 * Forensic scan: the one definition of what POST /api/v1/gates/forensic-scan
 * accepts and which modules it asks for (Doctrine #4). The route, the result
 * table and the tests all import this file.
 *
 * Pure: no I/O, no env. `errorSwallow` is the existing module that owns
 * swallowed errors; `forensicStub` owns the stub / hollow / dead-wire rules.
 */

const FORENSIC_MODULES = Object.freeze(['forensicStub', 'errorSwallow']);
const FORENSIC_SUITE = 'forensic';

const REPO_URL_RE = /^https:\/\/(?:www\.)?(github\.com|gitlab\.com)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i;
const REF_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const RULE_RE = /\b(?:forensicStub|errorSwallow):[a-z][a-z0-9-]*/;

/**
 * @param {unknown} body parsed JSON request body
 * @returns {{ok: true, repoUrl: string, ref: string|null, host: string, owner: string, repo: string}
 *         | {ok: false, error: string}}
 */
function parseForensicRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Body must be a JSON object: { repo_url, ref? }' };
  }
  const { repo_url: repoUrlRaw, ref: refRaw } = /** @type {Record<string, unknown>} */ (body);
  if (typeof repoUrlRaw !== 'string' || !repoUrlRaw.trim()) {
    return { ok: false, error: 'repo_url is required' };
  }
  const match = repoUrlRaw.trim().match(REPO_URL_RE);
  if (!match) {
    return { ok: false, error: 'repo_url must be an https://github.com/<owner>/<repo> or https://gitlab.com/<owner>/<repo> URL' };
  }
  let ref = null;
  if (refRaw !== undefined && refRaw !== null) {
    if (!isValidRef(refRaw)) {
      return { ok: false, error: 'ref must be a branch, tag or commit name (letters, digits, . _ / -)' };
    }
    ref = refRaw;
  }
  const host = match[1].toLowerCase();
  return { ok: true, repoUrl: `https://${host}/${match[2]}/${match[3]}`, ref, host, owner: match[2], repo: match[3] };
}

/** The rule id a finding line carries (`forensicStub:hollow-route`), else its module name. */
function ruleIdOf(raw, moduleName) {
  const m = typeof raw === 'string' ? raw.match(RULE_RE) : null;
  return m ? m[0] : String(moduleName);
}

/** A ref the queue may carry: the one definition the route and the worker share. */
function isValidRef(ref) {
  return typeof ref === 'string' && REF_RE.test(ref) && !ref.includes('..');
}

/** True for a module the forensic scan asked for. */
function isForensicModule(name) {
  return FORENSIC_MODULES.includes(name);
}

/** Per-severity counts of `[{severity}]`; an unknown severity counts as info. */
function countBySeverity(findings) {
  const out = { error: 0, warning: 0, info: 0 };
  for (const f of findings || []) {
    const k = f && (f.severity === 'error' || f.severity === 'warning') ? f.severity : 'info';
    out[k] += 1;
  }
  return out;
}

module.exports = {
  FORENSIC_MODULES,
  FORENSIC_SUITE,
  parseForensicRequest,
  isValidRef,
  ruleIdOf,
  isForensicModule,
  countBySeverity,
};
