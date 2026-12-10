/**
 * Secret Rotation Module — long-lived credentials, .env drift,
 * credentials that have lived in git far past their expected TTL.
 *
 * Existing secret scanners (gitleaks, truffleHog, our own `secrets`
 * module) answer "is there a secret in the code?" — which is a
 * committed-today question. Nobody answers "is there a secret in the
 * code that has lived there for 400 days and should have been
 * rotated 12 rotations ago?" That's the gap this module fills, and
 * it's one of the highest-signal findings in any mature repo.
 *
 * Rules (zero-dep; uses `git log --format=%at` via child_process):
 *
 *   error:   a live credential-shaped secret in a tracked file whose
 *            last modification is older than 90 days
 *            (rule: `secret-rotation:stale:<kind>:<rel>:<line>`)
 *   warning: a credential older than 30 days
 *            (rule: `secret-rotation:aging:<kind>:<rel>:<line>`)
 *   warning: .env.example drift — variables in .env that aren't in
 *            .env.example (or vice versa). Rotating a key requires
 *            a matching example; drift means contributors don't know
 *            what to set.
 *            (rule: `secret-rotation:env-drift:<var>`)
 *   warning: placeholder-looking values in .env.example that match a
 *            real secret shape — copy-paste risk.
 *            (rule: `secret-rotation:example-shaped-like-real:<var>`)
 *   info:    no .env.example present but .env is referenced in code
 *            (rule: `secret-rotation:no-example`)
 *
 * Secret detection re-uses the credential shapes from `src/core/config.js`
 * secretPatterns plus a few that matter for rotation specifically:
 * AWS access keys (AKIA/ASIA), GitHub tokens (ghp_/gho_/ghs_/github_pat_),
 * Stripe live keys (sk_live_*), Slack tokens (xox[bapors]-*), generic
 * `-----BEGIN PRIVATE KEY-----` blocks. (gluecron:allow-secret — a doc comment naming the PEM header, not a key)
 *
 * If the project isn't a git repo, or git isn't on PATH, stale/aging
 * checks degrade to the file's mtime — which is still more signal
 * than zero.
 *
 * Hosted scans without a local clone are tracked as Known Issue 262
 * (docs/ROADMAP.md): the git-blame calls need a Merjax hosted scan API.
 */

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { ParseIndex } = require('../core/parse-index');
const { extractAstSecretContext, JS_EXTS } = require('../core/ast-secret-literals');
const { isLoopbackDevPrivateKeyAt } = require('../core/loopback-dev-cert');
const BaseModule = require('./base-module');

// Excludes beyond BaseModule._collectFiles' defaults (KI #104).
const EXTRA_EXCLUDES = ['.terraform'];

const STALE_DAYS = 90;
const AGING_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Credential shape → (pattern, label). These are intentionally tight
// — loose patterns drown the report in false positives, and this
// module is about rotation signal, not catching every possible leak.
const CREDENTIAL_PATTERNS = [
  { kind: 'aws-access-key', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { kind: 'aws-secret',     re: /\baws[_-]?secret[_-]?access[_-]?key\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}["']?/gi },
  { kind: 'github-pat',     re: /\bghp_[A-Za-z0-9]{36,}\b/g },
  { kind: 'github-oauth',   re: /\bgho_[A-Za-z0-9]{36,}\b/g },
  { kind: 'github-server',  re: /\bghs_[A-Za-z0-9]{36,}\b/g },
  { kind: 'github-fine',    re: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { kind: 'stripe-live',    re: /\bsk_live_[A-Za-z0-9]{24,}\b/g },
  { kind: 'stripe-restricted', re: /\brk_live_[A-Za-z0-9]{24,}\b/g },
  { kind: 'slack-token',    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: 'google-api',     re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'anthropic-key',  re: /\bsk-ant-api\d{2}-[A-Za-z0-9_-]{32,}\b/g },
  { kind: 'openai-project-key', re: /\bsk-proj-[A-Za-z0-9_-]{48,}\b/g },
  { kind: 'npm-token',      re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: 'pypi-token',     re: /\bpypi-[A-Za-z0-9_-]{50,}\b/g },
  { kind: 'huggingface-token', re: /\bhf_[A-Za-z0-9]{34,}\b/g },
  { kind: 'groq-key',       re: /\bgsk_[A-Za-z0-9]{48,}\b/g },
  { kind: 'xai-key',        re: /\bxai-[A-Za-z0-9]{48,}\b/g },
  { kind: 'replicate-token', re: /\br8_[A-Za-z0-9]{37,}\b/g },
  { kind: 'stripe-webhook', re: /\bwhsec_[A-Za-z0-9]{32,}\b/g },
  { kind: 'private-key',    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g },
  { kind: 'jwt',            re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
];

// Fast pre-filter for AST constant-string folding in JS/TS files: only invoke
// the AST folder when a file contains concatenation, join, or regex syntax AND
// a plausible credential prefix/marker.
const AST_FOLD_CANDIDATE_RE = /(?:AKIA|ASIA|ghp_|gho_|ghs_|github_pat_|sk_live_|rk_live_|xox[baprs]-|AIza|sk-ant-|sk-proj-|npm_|pypi-|hf_|gsk_|xai-|r8_|whsec_|PRIVATE KEY|eyJ)/;

// Don't scan these file types for credential shapes — they produce
// false positives (test fixtures, lockfiles, binary blobs, etc.).
const SKIP_EXTENSIONS = new Set([
  '.lock', '.min.js', '.min.css', '.map', '.svg',
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp',
  '.pdf', '.zip', '.tar', '.gz', '.7z',
  '.woff', '.woff2', '.ttf', '.eot',
]);

// Example/fixture paths we trust to contain sample data
const SKIP_PATH_PARTS = ['fixtures/', 'examples/', 'test-data/', 'testdata/'];

// A JWT is judged by its OWN evidence, never by the file it sits in: a leaked
// token pasted into a README must still fire. Documentation tokens declare
// themselves: the jwt.io sample signature, an `exp` already in the past, a
// sample subject/name (a documentation identity), or an `example:` key on that exact line of an
// OpenAPI/Swagger document.
const JWT_IO_SAMPLE_SIGNATURE = 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
const SAMPLE_JWT_SUBJECT_RE = /^(?:1234567890|0123456789|123456|john\s+doe|jane\s+doe|user[-_ ]?id)$/i;
const API_DOC_MARKER_RE = /(?:@swagger\b|@openapi\b|^\s*["']?(?:openapi|swagger)["']?\s*:)/im;
const JWT_EXAMPLE_KEY_RE = /\bexamples?["']?\s*:/i;

function jwtPayload(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf-8'));
  } catch {
    return null;
  }
}

/** Does this JWT (and its line) show it is documentation or already dead? */
function jwtIsDocExample(token, content, lineNo, nowMs = Date.now()) {
  if (token.split('.')[2] === JWT_IO_SAMPLE_SIGNATURE) return true;
  const payload = jwtPayload(token);
  if (payload && typeof payload === 'object') {
    if (typeof payload.exp === 'number' && payload.exp * 1000 < nowMs) return true;
    if ([payload.sub, payload.name].some((v) => typeof v === 'string' && SAMPLE_JWT_SUBJECT_RE.test(v.trim()))) return true;
  }
  const line = content.split(/\r?\n/)[lineNo - 1] || '';
  return API_DOC_MARKER_RE.test(content) && JWT_EXAMPLE_KEY_RE.test(line);
}

/**
 * Provider-specific rotation steps (GT-C.22), keyed by the detector type ids
 * of src/modules/secrets.js. One table; `rotationStepsFor` is the only reader.
 */
const ROTATION_STEPS = {
  aws: ['Create a new access key for the IAM user or role (IAM > Users > Security credentials).', 'Deploy the new key everywhere the old one is used.', 'Deactivate, then delete, the leaked access key.', 'Review CloudTrail for calls made with the leaked key ID.'],
  github: ['Revoke the token at GitHub > Settings > Developer settings (or the fine-grained token page).', 'Issue a replacement with the narrowest scopes and update the consumers.', 'Review the audit log and the token\'s recent activity for unexpected access.'],
  stripe: ['Roll the key in the Stripe Dashboard (Developers > API keys > Roll key), choosing an expiry for the old one.', 'For a webhook secret, roll it on the endpoint and update the verifier.', 'Review recent API requests and events for unexpected activity.'],
  slack: ['Revoke the token (Slack app settings > OAuth & Permissions, or the legacy token page) and reinstall to get a new one.', 'Update the consumers, then check the workspace audit log.'],
  generic: ['Revoke or rotate the credential at the service that issued it.', 'Deploy the replacement to every consumer.', 'Review the provider\'s access logs for use of the old value.', 'Rewriting git history only helps after rotation: clones and caches keep the old value.'],
};

function rotationProviderFor(type) {
  const t = String(type || '').toLowerCase();
  if (t.startsWith('aws')) return 'aws';
  if (t.startsWith('github')) return 'github';
  if (t.startsWith('stripe')) return 'stripe';
  if (t.startsWith('slack')) return 'slack';
  return 'generic';
}

/** @returns {{ provider: string, steps: string[] }} */
function rotationStepsFor(type) {
  const provider = rotationProviderFor(type);
  return { provider, steps: ROTATION_STEPS[provider].slice() };
}

class SecretRotationModule extends BaseModule {
  constructor() {
    super(
      'secretRotation',
      'Secret Rotation — long-lived credentials in git, .env drift, placeholder/real example mismatch',
    );
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const now = Date.now();
    const isGit = this._isGitRepo(projectRoot);

    // 1. Find credential-shaped strings in tracked code, measure age
    const codeFiles = this._findCodeFiles(projectRoot);
    const parseIndex = (config && config.parseIndex) || new ParseIndex();
    let totalIssues = 0;
    let scanned = 0;
    const findings = [];

    for (const file of codeFiles) {
      const hits = this._scanForSecrets(file, projectRoot, parseIndex);
      if (hits.length === 0) continue;
      scanned += 1;
      const mtime = this._lastModifiedMs(file, projectRoot, isGit);
      const ageDays = mtime ? Math.round((now - mtime) / MS_PER_DAY) : null;
      for (const hit of hits) {
        findings.push({ ...hit, ageDays });
      }
    }

    for (const f of findings) {
      if (f.ageDays !== null && f.ageDays >= STALE_DAYS) {
        totalIssues += this._flag(result, `secret-rotation:stale:${f.kind}:${f.rel}:${f.line}`, {
          severity: 'error',
          file: f.rel,
          line: f.line,
          kind: f.kind,
          ageDays: f.ageDays,
          message: `${f.kind} credential at ${f.rel}:${f.line} has lived in git for ${f.ageDays} days — past the ${STALE_DAYS}-day rotation window`,
          suggestion: `Rotate this credential now. Even if it's never been exposed, a ${f.ageDays}-day-old key is a breach waiting to happen. After rotating, remove the old value from git history.`,
        });
      } else if (f.ageDays !== null && f.ageDays >= AGING_DAYS) {
        totalIssues += this._flag(result, `secret-rotation:aging:${f.kind}:${f.rel}:${f.line}`, {
          severity: 'warning',
          file: f.rel,
          line: f.line,
          kind: f.kind,
          ageDays: f.ageDays,
          message: `${f.kind} credential at ${f.rel}:${f.line} is ${f.ageDays} days old — approaching the ${STALE_DAYS}-day rotation window`,
          suggestion: 'Schedule rotation. Set a reminder, or move the value to a secret manager that rotates automatically (AWS Secrets Manager, Doppler, 1Password Secrets Automation).',
        });
      } else if (f.ageDays === null) {
        // Can't date it, but it's still a secret in code — escalate to warning
        totalIssues += this._flag(result, `secret-rotation:undatable:${f.kind}:${f.rel}:${f.line}`, {
          severity: 'warning',
          file: f.rel,
          line: f.line,
          kind: f.kind,
          message: `${f.kind} credential at ${f.rel}:${f.line} — could not determine age (not a git repo or file outside git)`,
          suggestion: 'Move to a secret manager regardless. If this is intentional sample data, move it under a fixtures/ path so scanners can skip it.',
        });
      }
    }

    // 2. .env drift checks
    totalIssues += this._checkEnvDrift(projectRoot, result);

    if (codeFiles.length === 0 && scanned === 0) {
      result.addCheck('secret-rotation:no-files', true, {
        severity: 'info',
        message: 'No code files to scan — skipping',
      });
      return;
    }

    result.addCheck('secret-rotation:summary', true, {
      severity: 'info',
      gitAware: isGit,
      message: `Secret rotation scan: ${codeFiles.length} file(s), ${findings.length} credential(s), ${totalIssues} issue(s)`,
    });
  }

  _isGitRepo(projectRoot) {
    // `_execFile`: a hosted scan holds git to the allow-list and a scrubbed env (GT-3.11).
    return this._execFile('git', ['rev-parse', '--is-inside-work-tree'], { cwd: projectRoot }).exitCode === 0;
  }

  _findCodeFiles(projectRoot) {
    // Shared walk replaced a private readdir sweep so --diff scans shrink the file set (KI #104).
    return this._collectFiles(projectRoot, ['*'], EXTRA_EXCLUDES).filter((full) => {
      const rel = repoRelative(projectRoot, full);
      // Test fixtures are never rotated — a credential-shaped string in a
      // *.test.js (or any other test path per the one canonical definition,
      // BaseModule._isTestPath / src/core/test-paths.js) is sample data, not
      // a live secret aging in production. Real secrets under src/ still age
      // normally; this is scoped to test paths only (Doctrine #4/#5).
      if (this._isTestPath(rel)) return false;
      if (SKIP_PATH_PARTS.some((p) => rel.includes(p))) return false;
      if (SKIP_EXTENSIONS.has(path.extname(full).toLowerCase())) return false;
      // Skip files > 1 MB — almost certainly generated/minified
      try {
        return fs.statSync(full).size <= 1024 * 1024;
      } catch {
        return false;
      }
    });
  }

  _scanForSecrets(file, projectRoot, parseIndex) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      return [];
    }
    const rel = repoRelative(projectRoot, file);
    const ext = path.extname(file).toLowerCase();
    const astCtx = JS_EXTS.has(ext) && AST_FOLD_CANDIDATE_RE.test(content)
      ? extractAstSecretContext(content, rel, parseIndex)
      : { foldedStrings: [], regexSpans: [] };
    const inRegex = (idx) => astCtx.regexSpans.some(([s, e]) => idx >= s && idx < e);
    const hits = [];
    for (const { kind, re } of CREDENTIAL_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(content)) !== null) {
        if (inRegex(m.index)) continue;
        const lineNo = content.slice(0, m.index).split(/\r?\n/).length;
        // De-duplicate: don't flag the same kind at the same line twice
        if (hits.find((h) => h.kind === kind && h.line === lineNo)) continue;
        if (kind === 'jwt' && jwtIsDocExample(m[0], content, lineNo)) continue;
        if (kind === 'private-key' && isLoopbackDevPrivateKeyAt(content, m.index)) continue;
        hits.push({ kind, rel, line: lineNo });
        if (hits.length > 50) return hits; // cap per file
      }
      for (const folded of astCtx.foldedStrings) {
        re.lastIndex = 0;
        let fm;
        while ((fm = re.exec(folded.value)) !== null) {
          if (hits.find((h) => h.kind === kind && h.line === folded.line)) continue;
          if (kind === 'jwt' && jwtIsDocExample(fm[0], content, folded.line)) continue;
          hits.push({ kind, rel, line: folded.line });
          if (hits.length > 50) return hits;
        }
      }
    }
    return hits;
  }

  /**
   * Get the most recent modification time for a file:
   *   - prefer `git log -1 --format=%at <file>` (author time of last commit)
   *   - fall back to fs.statSync(file).mtimeMs
   *   - return null if neither works
   */
  _lastModifiedMs(file, projectRoot, isGit) {
    if (isGit) {
      // `-n 1`, not `-1`: the hosted allow-list names exact spellings. A failed
      // git log is not an answer: the next age strategy is tried.
      const res = this._execFile('git', ['log', '-n', '1', '--format=%at', '--', file], { cwd: projectRoot });
      const out = res.exitCode === 0 ? res.stdout.trim() : '';
      if (out) {
        const secs = parseInt(out, 10);
        if (!Number.isNaN(secs) && secs > 0) return secs * 1000;
      }
    }
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return null;
    }
  }

  /**
   * Compare .env / .env.local against .env.example / .env.sample.
   * Flag variables present in one but not the other.
   */
  _checkEnvDrift(projectRoot, result) {
    const real = this._readEnvFile(projectRoot, ['.env', '.env.local', '.env.production']);
    const example = this._readEnvFile(projectRoot, ['.env.example', '.env.sample', '.env.template']);

    let issues = 0;

    if (real.found && !example.found) {
      // Check whether any code references a process.env.* var — if so, no example is a bug.
      issues += this._flag(result, 'secret-rotation:no-example', {
        severity: 'info',
        message: `Found ${real.path} but no .env.example — contributors have no way to know which vars they need to set`,
        suggestion: 'Commit a .env.example with every variable name (but no real values) so onboarding is one-command.',
      });
      return issues;
    }

    if (!real.found || !example.found) return issues;

    const realVars = new Set(Object.keys(real.vars));
    const exampleVars = new Set(Object.keys(example.vars));

    for (const v of realVars) {
      if (!exampleVars.has(v)) {
        issues += this._flag(result, `secret-rotation:env-drift:missing-from-example:${v}`, {
          severity: 'warning',
          variable: v,
          message: `${v} is set in ${real.path} but missing from ${example.path} — new contributors won't know they need it`,
          suggestion: `Add \`${v}=\` (empty placeholder) to ${example.path}.`,
        });
      }
    }
    for (const v of exampleVars) {
      if (!realVars.has(v)) {
        issues += this._flag(result, `secret-rotation:env-drift:missing-from-env:${v}`, {
          severity: 'info',
          variable: v,
          message: `${v} is documented in ${example.path} but not set in ${real.path}`,
          suggestion: `Either set ${v} in your local env, or remove it from ${example.path} if it's no longer used.`,
        });
      }
    }

    // Placeholder values in the example that look like real credentials
    for (const [k, v] of Object.entries(example.vars)) {
      if (!v) continue;
      for (const { kind, re } of CREDENTIAL_PATTERNS) {
        re.lastIndex = 0;
        if (re.test(v)) {
          issues += this._flag(result, `secret-rotation:example-shaped-like-real:${k}`, {
            severity: 'warning',
            variable: k,
            kind,
            message: `${example.path} entry \`${k}\` has a value that matches a real ${kind} shape — risk of accidental commit if someone copies the "example"`,
            suggestion: `Replace with an obvious placeholder like \`${k}=your-${kind}-here\` or \`${k}=REPLACE_ME\`.`,
          });
          break;
        }
      }
    }

    return issues;
  }

  _readEnvFile(projectRoot, candidates) {
    for (const name of candidates) {
      const full = path.join(projectRoot, name);
      if (!fs.existsSync(full)) continue;
      let content;
      try {
        content = fs.readFileSync(full, 'utf-8');
      } catch {
        continue;
      }
      const vars = {};
      for (const line of content.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const m = t.match(/^([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
        if (m) {
          // Strip surrounding quotes
          let val = m[2];
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          vars[m[1]] = val;
        }
      }
      return { found: true, path: name, vars };
    }
    return { found: false, path: null, vars: {} };
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = SecretRotationModule;
module.exports.rotationStepsFor = rotationStepsFor;
module.exports.rotationProviderFor = rotationProviderFor;
