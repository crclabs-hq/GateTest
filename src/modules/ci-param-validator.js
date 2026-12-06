/**
 * CI Parameter Validator — validates GitHub Actions `with:` inputs.
 *
 * When a workflow calls a reusable action with `uses:` + `with:`, the
 * called action declares its `inputs:` in its `action.yml`. This module:
 *
 *   1. Reads every .github/workflows/*.yml in the repo.
 *   2. For each `uses:` step that references a LOCAL action (./actions/foo
 *      or ./.github/actions/foo), reads the action's action.yml.
 *   3. Validates: required inputs provided, no unknown inputs passed.
 *
 * Also catches:
 *   - `workflow_call` reusable workflows: `with:` keys vs `inputs:` schema.
 *   - Missing `required: true` inputs on composite actions.
 *
 * External actions are not fetched at scan time. A small built-in table (below)
 * covers the most used first-party actions; every other external action is
 * reported as NOT CHECKED, by name, never as clean.
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule    = require('./base-module');
const { makeAutoFix } = require('../core/ai-fix-engine');
const staleCache = require('../core/eslint-cache-strategy');

// ─── YAML line-by-line mini parser (no dependency) ────────────────────────

function parseYamlInputs(content) {
  const inputs = {};
  let inInputsSection  = false;
  let inOnSection      = false;
  let inWorkflowCall   = false;
  let currentInput     = null;
  let inputIndent      = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line   = rawLine.replace(/#.*$/, '');
    const trimmed = line.trimStart();
    const indent  = line.length - trimmed.length;

    if (/^inputs\s*:/.test(trimmed)) {
      inInputsSection = true; inOnSection = false; inputIndent = null; continue;
    }
    if (/^on\s*:/.test(trimmed)) {
      inOnSection = true; continue;
    }
    if (inOnSection && /workflow_call\s*:/.test(trimmed)) {
      inWorkflowCall = true; continue;
    }
    if (inWorkflowCall && /^inputs\s*:/.test(trimmed)) {
      inInputsSection = true; continue;
    }

    // Detect leaving inputs section (a top-level key at indent 0 or 2)
    if (inInputsSection && indent === 0 && trimmed && !trimmed.startsWith('#')) {
      inInputsSection = false; currentInput = null; inputIndent = null;
    }

    if (!inInputsSection) continue;

    // Detect input name (2-space indented key)
    const inputNameMatch = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:/);
    if (inputNameMatch) {
      if (inputIndent === null) inputIndent = indent;
      if (indent === inputIndent) {
        currentInput = inputNameMatch[1];
        inputs[currentInput] = { required: false, default: undefined };
        continue;
      }
    }

    if (!currentInput) continue;

    if (/required\s*:\s*true/.test(trimmed))  inputs[currentInput].required = true;
    if (/default\s*:/.test(trimmed))           inputs[currentInput].default  = trimmed.split(':')[1]?.trim();
  }

  return inputs;
}

function parseWorkflowSteps(content) {
  const steps = [];
  let currentStep  = null;
  let inWith       = false;
  let withIndent   = null;
  let inSteps      = false;
  let stepsIndent  = 0;

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line    = rawLine.replace(/#.*$/, '');
    const trimmed = line.trimStart();
    const indent  = line.length - trimmed.length;

    if (/^steps\s*:/.test(trimmed)) { inSteps = true; stepsIndent = indent; }
    else if (inSteps && trimmed && !trimmed.startsWith('-') && indent <= stepsIndent) inSteps = false;

    // A job-level `uses:` (a reusable-workflow call) outside any `steps:`
    if (!inSteps && /^uses\s*:/.test(trimmed)) {
      currentStep = { uses: null, with: {}, line: i + 1 };
      steps.push(currentStep);
      inWith = false; withIndent = null;
    }

    // New step detected
    if (/^-\s+/.test(trimmed)) {
      currentStep = { uses: null, with: {}, line: i + 1 };
      steps.push(currentStep);
      inWith = false; withIndent = null;
    }

    if (!currentStep) continue;

    const usesMatch = trimmed.match(/^(?:-\s+)?uses\s*:\s*(.+)/);
    if (usesMatch) { currentStep.uses = usesMatch[1].trim(); continue; }

    if (/^(?:-\s+)?with\s*:/.test(trimmed)) {
      inWith = true; withIndent = null; continue;
    }

    if (inWith) {
      if (withIndent === null && trimmed) withIndent = indent;
      if (trimmed && indent > 0 && (withIndent === null || indent >= withIndent)) {
        const kvMatch = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)/);
        if (kvMatch) currentStep.with[kvMatch[1]] = kvMatch[2].trim();
      } else if (trimmed && indent < (withIndent || 999)) {
        inWith = false; withIndent = null;
      }
    }
  }

  return steps.filter(s => s.uses);
}

// ─── first-party actions: inputs from each published action.yml ────────────
// Source: https://raw.githubusercontent.com/actions/<name>/<tag>/action.yml
// (read-only GET of the public file at the tag shown; the `inputs:` keys).
// Checked 2026-11-13 at the moving major tags below. A tag not listed (a SHA
// pin, an older or newer major) is NOT CHECKED, never guessed.
const FIRST_PARTY_CHECKED = '2026-11-13';
const CHECKOUT_INPUTS = 'repository ref token ssh-key ssh-known-hosts ssh-strict ssh-user persist-credentials path clean filter sparse-checkout sparse-checkout-cone-mode fetch-depth fetch-tags show-progress lfs submodules set-safe-directory github-server-url allow-unsafe-pr-checkout';
const UPLOAD_INPUTS = 'name path if-no-files-found retention-days compression-level overwrite include-hidden-files';
const DOWNLOAD_INPUTS = 'name artifact-ids path pattern merge-multiple github-token repository run-id';
const FIRST_PARTY_INPUTS = {
  'actions/checkout': { v4: CHECKOUT_INPUTS, v5: CHECKOUT_INPUTS },
  'actions/setup-node': {
    v4: 'always-auth node-version node-version-file architecture check-latest registry-url scope token cache cache-dependency-path mirror mirror-token',
    v5: 'always-auth node-version node-version-file architecture check-latest registry-url scope token cache package-manager-cache cache-dependency-path mirror mirror-token',
  },
  'actions/setup-python': {
    v5: 'python-version python-version-file cache architecture check-latest token cache-dependency-path update-environment allow-prereleases freethreaded',
    v6: 'python-version python-version-file cache architecture check-latest token cache-dependency-path update-environment allow-prereleases freethreaded pip-version pip-install',
  },
  'actions/cache': {
    v4: 'path key restore-keys upload-chunk-size enableCrossOsArchive fail-on-cache-miss lookup-only save-always',
  },
  'actions/upload-artifact': { v4: UPLOAD_INPUTS, v5: UPLOAD_INPUTS },
  'actions/download-artifact': { v4: DOWNLOAD_INPUTS, v5: DOWNLOAD_INPUTS },
};

// `actions/setup-node@v4` / `@v4.1.0` -> the declared input names, or null when
// the action or its major is not in the table.
function firstPartyInputs(uses) {
  const m = /^([\w.-]+\/[\w.-]+)@v(\d+)(?:\.\d+){0,2}$/.exec(uses);
  const line = m && FIRST_PARTY_INPUTS[m[1]] && FIRST_PARTY_INPUTS[m[1]][`v${m[2]}`];
  return line ? line.split(' ') : null;
}

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}

// The declared input a mistyped key most likely meant, or undefined.
function didYouMean(key, declared) {
  const norm = (k) => k.toLowerCase().replace(/[-_]/g, '');
  const same = declared.find((k) => norm(k) === norm(key));
  if (same) return same;
  const near = declared.map((k) => [k, editDistance(norm(key), norm(k))]).sort((x, y) => x[1] - y[1])[0];
  return near && near[1] <= 2 && norm(key).length >= 5 ? near[0] : undefined;
}

// ─── resolve local action path ────────────────────────────────────────────

function resolveLocalAction(projectRoot, uses) {
  // Local: ./actions/foo, ./.github/actions/foo
  if (!uses.startsWith('./') && !uses.startsWith('../')) return null;
  const candidates = [
    path.join(projectRoot, uses, 'action.yml'),
    path.join(projectRoot, uses, 'action.yaml'),
    path.join(projectRoot, uses + '.yml'),
    path.join(projectRoot, uses + '.yaml'),
  ];
  return candidates.find(p => fs.existsSync(p)) || null;
}

// `docker://user:pass@registry/img` -> `docker://registry/img`: a reference can
// carry credentials, and findings are printed to consoles and PR comments.
function withoutCredentials(ref) {
  return ref.replace(/(:\/\/)[^/@\s]*@/, '$1');
}

const WORKFLOW_DIRS = [['.github', 'workflows'], ['.merjax', 'workflows'], ['.gluecron', 'workflows']]; // retired-ok: compatibility workflow directory

// ─── module ────────────────────────────────────────────────────────────────

class CiParamValidator extends BaseModule {
  constructor() {
    super('ciParamValidator', 'CI Parameter Validator — validates GitHub Actions with: inputs against action schemas');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    this._scanEslintCache(result, projectRoot);
    // `.github/workflows`, `.merjax/workflows`, and `.gluecron/workflows` share the step syntax. // retired-ok: compatibility workflow directory
    const workflowDirs = WORKFLOW_DIRS.map(d => path.join(projectRoot, ...d)).filter(d => fs.existsSync(d));

    if (workflowDirs.length === 0) {
      result.addCheck('ci-param-validator:no-workflows', true, {
        severity: 'info',
        notApplicable: true,
        message: 'No .github/workflows, .merjax/workflows, or .gluecron/workflows directory — CI param validation skipped', // retired-ok: compatibility workflow directory
      });
      return;
    }

    const workflowFiles = workflowDirs.flatMap((dir) => {
      try {
        return fs.readdirSync(dir).filter(f => f.endsWith('.yml') || f.endsWith('.yaml')).map(f => path.join(dir, f));
      } catch { return []; /* error-ok — an unreadable workflows directory contributes no files */ }
    });

    if (workflowFiles.length === 0) {
      result.addCheck('ci-param-validator:no-workflow-files', true, {
        severity: 'info',
        notApplicable: true,
        message: 'No workflow files found',
      });
      return;
    }

    const tally = { issues: 0, local: 0, firstParty: 0, notChecked: new Set(), steps: 0 };
    for (const wf of workflowFiles) {
      let wfContent;
      try { wfContent = fs.readFileSync(wf, 'utf-8'); } catch { continue; }
      for (const step of parseWorkflowSteps(wfContent)) {
        tally.steps++;
        this._checkStep(result, projectRoot, wf, step, tally);
      }
    }
    this._report(result, tally, workflowFiles.length);
  }

  /**
   * `eslint --cache` without `--cache-strategy content`, in package.json
   * scripts, workflow commands and argv arrays (src/core/eslint-cache-strategy.js).
   * Runs before the workflow early returns: a repo with no workflows still has scripts.
   */
  _scanEslintCache(result, projectRoot) {
    const files = this._collectFiles(projectRoot, ['.json', '.yml', '.yaml', '.js', '.mjs', '.cjs', '.ts'])
      .filter((f) => /(?:^|[\\/])package\.json$/.test(f)
        || (/\.ya?ml$/.test(f) && /[\\/]\.(?:github|gluecron|merjax)[\\/]workflows[\\/]/.test(f)) // retired-ok: compatibility .gluecron/workflows directory
        || (/\.(?:m?js|cjs|ts)$/.test(f) && !this._isTestPath(repoRelative(projectRoot, f))))
      .slice(0, 5000);
    for (const f of files) {
      let text;
      try { text = fs.readFileSync(f, 'utf-8'); } catch { continue; /* error-ok — an unreadable file contributes no finding */ }
      const rel = repoRelative(projectRoot, f);
      const lines = f.endsWith('package.json') ? staleCache.scriptsWithStaleCache(text).map(() => 1)
        : /\.ya?ml$/.test(f) ? staleCache.workflowLinesWithStaleCache(text)
          : staleCache.arrayLinesWithStaleCache(text);
      for (const line of lines) {
        result.addCheck(`ci-param-validator:eslint-cache-stale:${rel}:${line}`, false, {
          severity: 'warning',
          file: rel,
          line,
          message: `${rel}:${line} runs eslint with \`--cache\` but not \`--cache-strategy content\`: the default metadata strategy keys on size and mtime, so a same-size edit can reuse a stale pass`,
          suggestion: 'Add `--cache-strategy content` next to `--cache` so the cache is keyed on file contents.',
        });
      }
    }
  }

  /** Validate one `uses:` step against its local action.yml or the first-party table. */
  _checkStep(result, projectRoot, wf, step, tally) {
    const uses = step.uses.replace(/^['"]|['"]$/g, '');
    const actionYml = resolveLocalAction(projectRoot, uses);
    let declared = null;
    if (actionYml) {
      try { declared = parseYamlInputs(fs.readFileSync(actionYml, 'utf-8')); } catch { /* error-ok — an unreadable action.yml is listed as not checked */ }
      if (declared) tally.local++;
    } else {
      const names = firstPartyInputs(uses);
      if (names) {
        declared = Object.fromEntries(names.map((n) => [n, { required: false, default: undefined }]));
        tally.firstParty++;
      }
    }
    if (!declared) { tally.notChecked.add(withoutCredentials(uses)); return; }
    tally.issues += this._flagInputs(result, projectRoot, wf, { ...step, uses }, declared);
  }

  _flagInputs(result, projectRoot, wf, step, declaredInputs) {
    const wfRel = repoRelative(projectRoot, wf);
    const providedKeys = Object.keys(step.with);
    const declaredKeys = Object.keys(declaredInputs);
    let issues = 0;

    // Required inputs not provided
    for (const [key, meta] of Object.entries(declaredInputs)) {
      if (meta.required && meta.default === undefined && !providedKeys.includes(key)) {
        issues++;
        result.addCheck(`ci-param-validator:missing-required:${wfRel}:${step.uses}:${key}`, false, {
          severity: 'error',
          message: `Required input \`${key}\` not provided for action \`${step.uses}\` in \`${wfRel}\``,
          file: wfRel,
          line: step.line,
          fix: `Add \`${key}: <value>\` to the \`with:\` block of the \`${step.uses}\` step.`,
          autoFix: makeAutoFix(wf, 'ci-param-validator:missing-required', `Required input "${key}" not provided for action ${step.uses}`, step.line, `Add "${key}: <value>" to the with: block`),
        });
      }
    }

    // Unknown inputs passed (typos)
    for (const key of providedKeys) {
      if (declaredKeys.includes(key)) continue;
      issues++;
      const similar = didYouMean(key, declaredKeys);
      const hint    = similar ? ` Did you mean \`${similar}\`?` : '';
      result.addCheck(`ci-param-validator:unknown-input:${wfRel}:${step.uses}:${key}`, false, {
        severity: 'warning',
        message: `Unknown input \`${key}\` passed to action \`${step.uses}\` in \`${wfRel}\`.${hint} Declared inputs: ${declaredKeys.join(', ')}`,
        file: wfRel,
        line: step.line,
        fix: `Remove \`${key}\` from the \`with:\` block or check the action's action.yml.${hint}`,
        autoFix: makeAutoFix(wf, 'ci-param-validator:unknown-input', `Unknown input "${key}" for action ${step.uses}`, step.line, similar ? `Rename "${key}" to "${similar}"` : `Remove "${key}" from the with: block`),
      });
    }
    return issues;
  }

  /** Three-state answer: N validated / found / M NOT CHECKED (listed). */
  _report(result, tally, fileCount) {
    const validated = tally.local + tally.firstParty;
    const listed = [...tally.notChecked];
    const names = listed.length > 15 ? `${listed.slice(0, 15).join(', ')} and ${listed.length - 15} more` : listed.join(', ');
    if (tally.steps === 0) {
      result.addCheck('ci-param-validator:no-uses-steps', true, {
        severity: 'info',
        notApplicable: true,
        message: `No \`uses:\` steps in ${fileCount} workflow file(s) — nothing to validate`,
      });
    } else if (validated === 0) {
      this._notChecked(result, `none of the ${listed.length} action(s) used could be validated: ${names} (only local actions and the built-in first-party table, checked ${FIRST_PARTY_CHECKED}, are validated)`);
    } else if (tally.issues === 0) {
      const tail = listed.length ? `; ${listed.length} external action(s) NOT CHECKED: ${names}` : '';
      result.addCheck('ci-param-validator:clean', true, {
        severity: 'info',
        message: `${validated} action(s) validated (${tally.local} local, ${tally.firstParty} first-party from the built-in table) across ${fileCount} workflow file(s)${tail}`,
      });
    }
  }
}

module.exports = CiParamValidator;
