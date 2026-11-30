/**
 * A live credential committed in a dotenv TEMPLATE is still a leak.
 *
 * `.env.example` / `.env.sample` are committed on purpose and hold
 * placeholders, so the main walk never reads them (their extension is not a
 * scanned one, and `example` is a fixture token). That exempted the whole
 * file: a real `sk_live_` key pasted into one blocked nothing.
 *
 * This pass keeps templates exempt for placeholders and blocks only a value
 * that the module's OWN live-format test accepts: a vendor-shaped match that
 * is not a published example and not visibly synthetic (`_couldBeLive`).
 * There is no detector here: patterns, liveness and filler tests are the
 * module's, handed in by the caller (doctrine 4).
 */
const fs = require('fs');
const path = require('path');
const { secretShape } = require('../core/secret-value-shape');

const TEMPLATE_EXTENSIONS = ['.example', '.sample', '.template', '.dist'];
const ELIDED_RE = /\.{3,}|\u2026/; // `-----BEGIN ...-----MIIE...` describes a format
const TEMPLATE_NAME_RE = /^\.env(?:\.[\w-]+)*\.(?:example|sample|template|dist)$/i;

/**
 * @param {object} mod - the secrets module (patterns, _couldBeLive, _collectFiles, _isTestPath)
 * @param {string} projectRoot
 * @param {object} result
 * @param {{vendorTypes: Set<string>, isFiller: (v: string) => boolean, inFixtureDir: (relDir: string) => boolean, repoRelative: (root: string, file: string) => string}} deps
 * @returns {number} how many template files carried a live-format credential
 */
function checkEnvTemplates(mod, projectRoot, result, deps) {
  const patterns = mod.patterns.filter((p) => deps.vendorTypes.has(p.type));
  let flagged = 0;
  for (const file of mod._collectFiles(projectRoot, TEMPLATE_EXTENSIONS, [], { agentFiles: true })) {
    if (!TEMPLATE_NAME_RE.test(path.basename(file))) continue;
    const rel = deps.repoRelative(projectRoot, file).replace(/\\/g, '/');
    if (mod._isTestPath(rel) || deps.inFixtureDir(path.posix.dirname(rel) + '/')) continue;
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch (err) {
      // Part of the job could not run: said with the path and reason, never a silent clean (doctrine 1).
      result.addCheck(`secrets:env-template-not-checked:${rel}`, true, {
        severity: 'info', notChecked: true, partial: true, file: rel,
        message: `${rel} was NOT CHECKED for live credentials: it could not be read (${(err && err.code) || 'read failed'})`,
      });
      continue;
    }
    // A commented live key is as live as any other: the marker goes, the value is judged.
    const lines = content.split(/\r?\n/).map((l) => l.replace(/^\s*[#;]+\s?/, ''));
    const found = [];
    lines.forEach((line, i) => {
      for (const p of patterns) {
        const m = [...line.matchAll(p.regex)].find((hit) => !deps.isFiller(hit[0].toLowerCase())
          && !(p.illustrationIfElided && ELIDED_RE.test(line)) && mod._couldBeLive(p, hit[0], lines, i));
        if (!m) continue;
        found.push({ type: p.type, line: i + 1, shape: secretShape(m[0]) });
        break;
      }
    });
    if (found.length === 0) continue;
    flagged += 1;
    result.addCheck(`secrets:${rel}`, false, {
      severity: 'error',
      file: rel,
      line: found[0].line,
      message: `${found.length} live-format credential(s) in a dotenv template (${[...new Set(found.map((f) => f.type))].slice(0, 4).join(', ')}) — a template holds placeholders, not keys`,
      evidence: found.slice(0, 5).map((f) => `${f.type} at line ${f.line}: ${f.shape}`).join('; '),
      details: found.map(({ type, line }) => ({ type, line })),
      liveFormatCredential: true,
      suggestion: 'Rotate the key, then replace the value with a placeholder such as `<your-api-key>`',
    });
  }
  return flagged;
}

module.exports = { checkEnvTemplates, TEMPLATE_NAME_RE };
