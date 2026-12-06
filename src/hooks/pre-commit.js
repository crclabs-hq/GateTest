#!/usr/bin/env node
'use strict';

/**
 * GT-D.13: GateTest Pre-Commit Hook.
 * Runs three-state-honest checks (PASSED exit 0, BLOCKED exit 1, NOT CHECKED exit 2)
 * on staged or passed files via src/core/ci-adapter-reports.js.
 * Works directly (.git/hooks/pre-commit, npm run precommit) and via .pre-commit-hooks.yaml.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const acorn = require('acorn');
const { formatPreCommitHookVerdict, fromRunnerSummary } = require('../core/ci-adapter-reports');

const BINARY_SNIFF_BYTES = 8192;
const SECRET_CHECKS = [
  { id: 'pre-commit:secret-private-key', re: new RegExp('-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE ' + 'KEY-----') },
  { id: 'pre-commit:secret-aws-key', re: new RegExp('\\bAK' + 'IA[0-9A-Z]{16}\\b') },
  { id: 'pre-commit:secret-gh-token', re: new RegExp('\\bgh[pousr]_' + '[A-Za-z0-9]{20,}\\b') },
  { id: 'pre-commit:secret-api-key', re: new RegExp('\\bsk_' + 'live_[A-Za-z0-9]{16,}\\b') },
  { id: 'pre-commit:secret-assignment', re: /\b(?:api[_-]?key|apikey|secret|password|passwd|pwd)\s*[:=]\s*['"][^'"\s]{12,}['"]/i },
];
const PLACEHOLDER_RE = /(?:example|changeme|placeholder|dummy|your[_-]|xxxx|redacted|test[_-]?(?:key|secret|pass))/i;

function parsePreCommitArgs(argv) {
  const opts = { projectRoot: null, suite: null, failOnNotChecked: true, json: false, files: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--project' && argv[i + 1]) opts.projectRoot = path.resolve(argv[++i]);
    else if (arg.startsWith('--project=')) opts.projectRoot = path.resolve(arg.slice(10));
    else if (arg === '--suite' && argv[i + 1]) opts.suite = argv[++i];
    else if (arg.startsWith('--suite=')) opts.suite = arg.slice(8);
    else if (arg === '--no-fail-on-not-checked') opts.failOnNotChecked = false;
    else if (arg === '--fail-on-not-checked') opts.failOnNotChecked = true;
    else if (arg === '--json') opts.json = true;
    else if (!arg.startsWith('-')) opts.files.push(arg);
  }
  return opts;
}

function collectStagedFiles(projectRoot) {
  try {
    const out = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], {
      cwd: projectRoot,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, files: out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) };
  } catch (err) {
    return { ok: false, files: [], error: err && err.message ? err.message.split('\n')[0] : 'git diff failed' };
  }
}

function parseJsSyntax(content) {
  let lastErr = null;
  for (const sourceType of ['script', 'module']) {
    try {
      acorn.parse(content, { ecmaVersion: 'latest', sourceType, allowHashBang: true });
      return null;
    } catch (err) {
      lastErr = err;
    }
  }
  return lastErr;
}

function resolveContainedFile(projectRoot, file) {
  const rootReal = fs.realpathSync(projectRoot);
  const abs = path.isAbsolute(file) ? file : path.resolve(projectRoot, file);
  const real = fs.realpathSync(abs);
  const rel = path.relative(rootReal, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return { abs: real, rel: rel.split(path.sep).join('/') };
}

function evaluatePreCommitFiles(projectRoot, files, options = {}) {
  const findings = [];
  let unparsedFiles = 0;
  let notCheckedCount = 0;

  for (const rawFile of files) {
    let resolved;
    try {
      resolved = resolveContainedFile(projectRoot, rawFile);
    } catch (err) {
      unparsedFiles += 1;
      void err;
      continue;
    }
    if (!resolved) {
      notCheckedCount += 1;
      continue;
    }
    let buf;
    try {
      const st = fs.statSync(resolved.abs);
      if (!st.isFile()) continue;
      buf = fs.readFileSync(resolved.abs);
    } catch (err) {
      unparsedFiles += 1;
      void err;
      continue;
    }
    if (buf.subarray(0, BINARY_SNIFF_BYTES).includes(0)) continue;

    const content = buf.toString('utf-8');
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const rule of SECRET_CHECKS) {
        if (rule.re.test(line) && !PLACEHOLDER_RE.test(line)) {
          findings.push({
            ruleId: rule.id,
            severity: 'critical',
            file: resolved.rel,
            line: i + 1,
            message: `Potential credential detected: ${line.trim().slice(0, 120)}`,
            blocking: true,
          });
        }
      }
      if (/\.(?:js|mjs|cjs|ts|tsx|jsx)$/.test(resolved.rel) && /^\s*debugger\s*;?\s*$/.test(line)) {
        findings.push({
          ruleId: 'pre-commit:debugger',
          severity: 'high',
          file: resolved.rel,
          line: i + 1,
          message: 'debugger statement left in source',
          blocking: true,
        });
      }
    }

    if (resolved.rel.endsWith('.json')) {
      try {
        JSON.parse(content);
      } catch (err) {
        findings.push({
          ruleId: 'pre-commit:json-syntax',
          severity: 'high',
          file: resolved.rel,
          line: 1,
          message: `Invalid JSON: ${err && err.message ? err.message : 'parse error'}`,
          blocking: true,
        });
      }
    } else if (/\.(?:js|mjs|cjs)$/.test(resolved.rel)) {
      const syntaxErr = parseJsSyntax(content);
      if (syntaxErr) {
        findings.push({
          ruleId: 'pre-commit:js-syntax',
          severity: 'high',
          file: resolved.rel,
          line: syntaxErr.loc && syntaxErr.loc.line ? syntaxErr.loc.line : 1,
          message: `JavaScript syntax error: ${syntaxErr.message}`,
          blocking: true,
        });
      }
    }
  }

  const blockingCount = findings.filter((f) => f.blocking).length;
  const warningCount = findings.length - blockingCount;
  const gateStatus = blockingCount > 0 ? 'BLOCKED' : (unparsedFiles > 0 || notCheckedCount > 0 ? 'NOT CHECKED' : 'PASSED');
  return formatPreCommitHookVerdict(
    { gateStatus, blockingCount, warningCount, notCheckedCount, unparsedFiles, findings },
    { failOnNotChecked: options.failOnNotChecked !== false },
  );
}

async function runPreCommit(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const projectRoot = path.resolve(opts.projectRoot || process.cwd());
  const failOnNotChecked = opts.failOnNotChecked !== false;

  if (opts.summary) {
    return formatPreCommitHookVerdict(fromRunnerSummary(opts.summary), { failOnNotChecked });
  }

  if (opts.suite) {
    const { GateTest } = require('../index');
    const gt = new GateTest(projectRoot, { silent: true, diff: true, noArtifacts: true });
    gt.init();
    const summary = await gt.runSuite(opts.suite);
    return formatPreCommitHookVerdict(fromRunnerSummary(summary), { failOnNotChecked });
  }

  let files = Array.isArray(opts.files) && opts.files.length > 0 ? opts.files : null;
  if (!files) {
    const staged = collectStagedFiles(projectRoot);
    if (!staged.ok) {
      return formatPreCommitHookVerdict(
        { gateStatus: 'NOT CHECKED', blockingCount: 0, warningCount: 0, notCheckedCount: 1, unparsedFiles: 0, findings: [] },
        { failOnNotChecked },
      );
    }
    files = staged.files;
  }

  if (files.length === 0) {
    return formatPreCommitHookVerdict(
      { gateStatus: 'PASSED', blockingCount: 0, warningCount: 0, notCheckedCount: 0, unparsedFiles: 0, findings: [] },
      { failOnNotChecked },
    );
  }

  return evaluatePreCommitFiles(projectRoot, files, { failOnNotChecked });
}

async function main(argv = process.argv.slice(2)) {
  const parsed = parsePreCommitArgs(argv);
  try {
    const verdict = await runPreCommit(parsed);
    const output = parsed.json ? JSON.stringify(verdict, null, 2) : verdict.summary;
    const stream = verdict.shouldBlock ? process.stderr : process.stdout;
    stream.write(`${output}\n`);
    return verdict.exitCode;
  } catch (err) {
    process.stderr.write(`GateTest pre-commit hook error: ${err && err.message ? err.message : String(err)}\n`);
    return 2;
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code));
}

module.exports = {
  main,
  runPreCommit,
  evaluatePreCommitFiles,
  collectStagedFiles,
  parsePreCommitArgs,
};
