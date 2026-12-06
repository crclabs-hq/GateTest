/**
 * A live credential committed in a dotenv TEMPLATE is still a leak.
 *
 * `.env.example` / `.env.sample` are committed on purpose and hold
 * placeholders, so the main walk never reads them (their extension is not a
 * scanned one, and `example` is a fixture token). That exempted the whole
 * file: a real `sk_live_` key pasted into one blocked nothing.
 *
 * This pass keeps templates exempt for placeholders and blocks only a value
 * the canonical detector (`SecretsModule._findInContent`) marks
 * `liveCredential: true` (provider-shaped live format + checksum/pairing via
 * `src/core/live-credential-format.js`, or PEM with key material).
 * There is no second detector here (doctrine 4).
 */
const fs = require('fs');
const path = require('path');
const { WALK_EXCLUDES, SECRET_SCAN_INCLUDES, isSourceNamedDir } = require('../core/walk-excludes');
const { getScanIgnoreMatcher, includeIgnoredFiles } = require('../core/gitignore');
const { isGateTestOutputFile, configuredReportDirRel } = require('../core/report-paths');
const { pathInScope } = require('../core/scan-paths');
const { normToken } = require('../core/ignore-rule-id');

const TEMPLATE_EXTENSIONS = ['.example', '.sample', '.template', '.dist'];
const SEGMENT_CHARS = new Set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-');
const NOOP_RESULT = { addCheck() {} };

/** `.env.example`, `.env.local.sample`, in any case: `.env`, any word segments, then a template extension. */
function isEnvTemplate(name) {
  const [head, env, ...rest] = name.split('.');
  if (head !== '' || String(env).toLowerCase() !== 'env' || rest.length === 0) return false;
  const ext = rest.pop().toLowerCase();
  if (!TEMPLATE_EXTENSIONS.includes(`.${ext}`)) return false;
  return rest.every((segment) => segment !== '' && [...segment].every((ch) => SEGMENT_CHARS.has(ch)));
}

/**
 * Walk for in-scope dotenv templates only, applying `isEnvTemplate`, `_isTestPath`,
 * and `inFixtureDir` BEFORE `ScanLimits` admission and `_filesRead` accounting so
 * unrelated `.dist`/`.sample`/`.example`/`.template` files never pollute `notChecked`
 * or `_filesRead`, while oversize templates still hit `ScanLimits` honestly.
 */
function collectEnvTemplates(mod, projectRoot, deps) {
  mod._testRoot = projectRoot;
  const ignoreMatcher = includeIgnoredFiles() ? null : getScanIgnoreMatcher(projectRoot, { agentFiles: true });
  const reportDirs = configuredReportDirRel(projectRoot);
  const inc = SECRET_SCAN_INCLUDES;
  const candidates = [];

  const walk = (dir, inAgentDir = false) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const agentDir = entry.isDirectory() && inc.dirs.includes(entry.name);
      if (WALK_EXCLUDES.includes(entry.name) && !agentDir
        && !(entry.isDirectory() && isSourceNamedDir(deps.repoRelative(projectRoot, dir).split('/').filter(Boolean), entry.name))) continue;
      if (inAgentDir && entry.isDirectory() && inc.skipUnder.includes(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (ignoreMatcher && ignoreMatcher(deps.repoRelative(projectRoot, fullPath), true)) continue;
        walk(fullPath, inAgentDir || agentDir);
      } else if (entry.isFile()) {
        if (!isEnvTemplate(entry.name)) continue;
        const rel = deps.repoRelative(projectRoot, fullPath).replace(/\\/g, '/');
        if (ignoreMatcher && ignoreMatcher(rel, false)) continue;
        if (isGateTestOutputFile(projectRoot, fullPath, reportDirs)) continue;
        if (mod._isTestPath(rel) || deps.inFixtureDir(`${path.posix.dirname(rel)}/`)) continue;
        candidates.push(fullPath);
      }
    }
  };
  walk(projectRoot);

  let inScope = mod._scanPathFilter
    ? candidates.filter((f) => pathInScope(mod._scanPathFilter, deps.repoRelative(projectRoot, f)))
    : candidates;
  if (mod._respectsIncremental !== false && mod._incrementalContext && mod._incrementalContext.changedFilesAbs instanceof Set) {
    const changed = mod._incrementalContext.changedFilesAbs;
    inScope = inScope.filter((f) => changed.has(f));
  }

  const read = mod._sizeLimits(projectRoot).filter(inScope, projectRoot);
  if (mod._filesRead instanceof Map) {
    const key = normToken(mod.name);
    if (!mod._filesRead.has(key)) mod._filesRead.set(key, new Set());
    for (const f of read) mod._filesRead.get(key).add(deps.repoRelative(projectRoot, f));
  }
  return read;
}

/**
 * @param {object} mod - the secrets module (_sizeLimits, _isTestPath, _findInContent)
 * @param {string} projectRoot
 * @param {object} result
 * @param {{inFixtureDir: (relDir: string) => boolean, repoRelative: (root: string, file: string) => string}} deps
 * @returns {number} how many template files carried a live-format credential
 */
function checkEnvTemplates(mod, projectRoot, result, deps) {
  let flagged = 0;
  for (const file of collectEnvTemplates(mod, projectRoot, deps)) {
    const rel = deps.repoRelative(projectRoot, file).replace(/\\/g, '/');
    let content;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch (err) {
      // Part of the job could not run: said with the path and reason, never a silent clean (doctrine 1).
      result.addCheck(`secrets:env-template-not-checked:${rel}`, true, {
        severity: 'info',
        notChecked: true,
        partial: true,
        file: rel,
        message: `${rel} was NOT CHECKED for live credentials: it could not be read (${(err && err.code) || 'read failed'})`,
      });
      continue;
    }
    // A commented live key in a template is as live as any other: strip leading `#`/`;` markers before judging.
    const stripped = content.split(/\r?\n/).map((l) => l.replace(/^\s*[#;][\s#;]*/, '')).join('\n');
    const { found } = mod._findInContent(stripped, file, rel, rel, NOOP_RESULT);
    const liveHits = found.filter((h) => h.liveCredential === true);
    if (liveHits.length === 0) continue;
    flagged += 1;
    result.addCheck(`secrets:${rel}`, false, {
      severity: 'error',
      // Explicit confidence wins over signal-based downgrades (e.g. `image/*` MIME glob
      // tricking JS block-comment detection, or `docs/.env.example` / `demo/.env.example`).
      confidence: 1,
      file: rel,
      line: liveHits[0].line,
      message: `${liveHits.length} live-format credential(s) in a dotenv template (${[...new Set(liveHits.map((f) => f.type))].slice(0, 4).join(', ')}) — a template holds placeholders, not keys`,
      evidence: liveHits.slice(0, 5).map((f) => `${f.type} at line ${f.line}: ${f.shape}`).join('; '),
      details: liveHits.map(({ live: _l, liveCredential: _lc, shape: _s, ...f }) => f),
      liveCredential: true,
      suggestion: 'Rotate the key, then replace the value with a placeholder such as `<your-api-key>`',
    });
  }
  return flagged;
}

module.exports = { checkEnvTemplates, isEnvTemplate };
