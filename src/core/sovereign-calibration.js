'use strict';

/**
 * Sovereign AST/CFG Prover Precision & Recall Calibration Engine.
 *
 * Evaluates GateTest's deterministic AST/CFG security provers against
 * multi-variant positive (vulnerable) and negative (clean control) suites and
 * computes exact tp/fp/tn/fn, precision, recall, falsePositiveRate, and
 * Wilson 95% lower bound using the ONE definition in `src/core/rule-standing.js`.
 *
 * Four-state honesty: synthetic calibration counts are ALWAYS reported under
 * `syntheticControlSuite` and kept strictly separate from `externalRealCorpus`
 * and human-judged field verdicts in `website/app/data/rule-standing.json`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  wilsonLowerBound,
  MIN_JUDGED,
  PROVEN_BOUND,
  WARNING_BOUND,
} = require('./rule-standing');
const { analyzeJsTaint } = require('./cfg-taint');
const { analyzePhpWordPress } = require('./ast-php');
const { analyzePythonSecurity } = require('./ast-python');
const { parseSqlDdlAst } = require('./ast-sql-ddl');
const { parseBashScript } = require('./ast-bash');
const { auditSovereignTemplateContent } = require('./sovereign-ci-templates');
const { auditIdeExtensionDir } = require('./ide-extension-audit');
const {
  classifyIpAddress,
  isBlockedMetadataOrLinkLocal,
  isLoopbackHost,
} = require('./target-ownership-guard');
const { WALK_EXCLUDES } = require('./walk-excludes');
const { buildCalibrationSuites } = require('./sovereign-calibration-cases');
const { buildPythonCalibrationSuites } = require('./sovereign-calibration-python');

const MIN_CALIBRATED_TRIALS = 75;
const MAX_SOVEREIGN_FP_RATE = 0.05;
const SKIP_DIRS = new Set(WALK_EXCLUDES);

const round4 = (x) => (x === null || x === undefined ? null : Math.round(x * 10000) / 10000);

function detectUnsafeSqlDdl(sql) {
  const ast = parseSqlDdlAst(sql);
  const findings = [];
  for (const node of ast.nodes) {
    if (node.type === 'AddColumn' && node.missingDefault) {
      findings.push({ rule: 'sql:add-notnull-no-default', line: node.line });
    } else if (node.type === 'CreateIndex' && (!node.concurrently || node.inTransaction)) {
      findings.push({ rule: 'sql:index-lock', line: node.line });
    } else if (node.type === 'AddConstraint' && node.validatesExistingRows) {
      findings.push({ rule: 'sql:constraint-lock', line: node.line });
    } else if ((node.type === 'Delete' || node.type === 'Update') && !node.hasWhere) {
      findings.push({ rule: 'sql:unscoped-mutation', line: node.line });
    } else if (node.type === 'DropTable' && !ast.rebuiltTables.has(String(node.table || '').toLowerCase())) {
      findings.push({ rule: 'sql:drop-table', line: node.line });
    }
  }
  return findings;
}

function extractRawHostFromUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  const idx = s.indexOf('://');
  if (idx === -1) return '';
  let rest = s.slice(idx + 3);
  const cut = rest.search(/[/?#]/);
  if (cut !== -1) rest = rest.slice(0, cut);
  const at = rest.lastIndexOf('@');
  if (at !== -1) rest = rest.slice(at + 1);
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    return close !== -1 ? rest.slice(0, close + 1).toLowerCase() : rest.toLowerCase();
  }
  const colon = rest.indexOf(':');
  return (colon !== -1 ? rest.slice(0, colon) : rest).toLowerCase();
}

function isSsrfTargetBlocked(item) {
  const rawUrl = String((item && item.url) || '');
  const allowLoopback = Boolean(item && item.allowLoopback);
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  const rawBare = extractRawHostFromUrl(rawUrl).replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  const bareHost = String(parsed.hostname || '').toLowerCase().trim().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  if (!bareHost) return true;
  if (isBlockedMetadataOrLinkLocal(bareHost) || (rawBare && isBlockedMetadataOrLinkLocal(rawBare))) return true;
  const hostIp = classifyIpAddress(bareHost);
  const rawIp = rawBare ? classifyIpAddress(rawBare) : hostIp;
  if (rawIp.kind === 'ipv4' && rawBare !== rawIp.canonical) return true;
  if (hostIp.isMapped || rawIp.isMapped) return true;
  if (isLoopbackHost(bareHost)) {
    if (!allowLoopback) return true;
    const canonicalLoop = bareHost === '127.0.0.1' || bareHost === '::1' || bareHost === 'localhost' || bareHost.endsWith('.localhost');
    return !canonicalLoop;
  }
  return Boolean(hostIp.blocked);
}

function evaluateCase(suite, sample, tmpBase, idx, polarity) {
  const { prover, ruleId } = suite;
  if (prover === 'cfg-taint') {
    const targetSink = ruleId.slice('taint:'.length);
    const res = analyzeJsTaint(sample, `case-${idx}.js`);
    return res.findings.some((f) => f.sink === targetSink);
  }
  if (prover === 'ast-php') {
    const res = analyzePhpWordPress(sample, `case-${idx}.php`);
    return res.findings.some((f) => f.rule === ruleId);
  }
  if (prover === 'ast-python') {
    const res = analyzePythonSecurity(sample, `case-${idx}.py`);
    return res.findings.some((f) => f.rule === ruleId);
  }
  if (prover === 'ast-sql-ddl') {
    return detectUnsafeSqlDdl(sample).length > 0;
  }
  if (prover === 'ast-bash') {
    const ast = parseBashScript(sample);
    if (ruleId === 'bash-safety:pipe-to-shell') return ast.pipeToShellSinks.length > 0;
    return ast.unquotedExpansions.length > 0;
  }
  if (prover === 'sovereign-ci-templates') {
    const res = auditSovereignTemplateContent(sample.content, sample.dialect);
    return !res.ok;
  }
  if (prover === 'ide-extension-audit') {
    const dir = path.join(tmpBase, `${polarity}-${idx}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(sample.manifest), 'utf8');
    fs.writeFileSync(path.join(dir, 'extension.js'), sample.entry, 'utf8');
    const res = auditIdeExtensionDir(dir);
    return !res.ok;
  }
  if (prover === 'target-ownership-guard') {
    return isSsrfTargetBlocked(sample);
  }
  return false;
}

/**
 * Scan a real external open-source directory (e.g. downloaded WordPress plugins
 * or JS repos) with zero crashes and report findings honestly separated from
 * synthetic control calibration.
 */
function scanRealCorpusDirectory(corpusDir, options = {}) {
  const maxFiles = Number(options.maxFiles) || 1500;
  if (!corpusDir) {
    return {
      status: 'not-checked',
      reason: 'no --real-corpus directory supplied',
      directory: null,
      filesScanned: 0,
      crashes: 0,
      totalFindings: 0,
      byProver: {},
      findingsSample: [],
    };
  }
  const absDir = path.resolve(corpusDir);
  if (!fs.existsSync(absDir)) {
    return {
      status: 'not-checked',
      reason: `directory not found: ${absDir}`,
      directory: absDir,
      filesScanned: 0,
      crashes: 0,
      totalFindings: 0,
      byProver: {},
      findingsSample: [],
    };
  }

  const byProver = { 'cfg-taint': 0, 'ast-php': 0, 'ast-python': 0, 'ast-sql-ddl': 0, 'ast-bash': 0, 'sovereign-ci-templates': 0 };
  const findingsSample = [];
  let filesScanned = 0;
  let crashes = 0;
  let totalFindings = 0;

  const queue = [absDir];
  while (queue.length > 0 && filesScanned < maxFiles) {
    const cur = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (filesScanned >= maxFiles) break;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) queue.push(full);
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      const rel = path.relative(absDir, full).split(path.sep).join('/');
      const isCiYaml = (ext === '.yml' || ext === '.yaml')
        && (rel.includes('.github/workflows/') || rel.includes('.forgejo/workflows/') || ent.name === '.gitlab-ci.yml');
      if (!['.js', '.mjs', '.cjs', '.ts', '.tsx', '.php', '.py', '.sql', '.sh', '.bash'].includes(ext) && !isCiYaml) continue;

      let src;
      try {
        const stat = fs.statSync(full);
        if (stat.size > 512 * 1024) continue;
        src = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      filesScanned += 1;
      try {
        let count = 0;
        let prover = null;
        if (['.js', '.mjs', '.cjs', '.ts', '.tsx'].includes(ext)) {
          prover = 'cfg-taint';
          count = analyzeJsTaint(src, rel).findings.length;
        } else if (ext === '.php') {
          prover = 'ast-php';
          count = analyzePhpWordPress(src, rel).findings.length;
        } else if (ext === '.py') {
          prover = 'ast-python';
          count = analyzePythonSecurity(src, rel).findings.length;
        } else if (ext === '.sql') {
          prover = 'ast-sql-ddl';
          count = detectUnsafeSqlDdl(src).length;
        } else if (ext === '.sh' || ext === '.bash') {
          prover = 'ast-bash';
          const ast = parseBashScript(src);
          count = ast.pipeToShellSinks.length + ast.unquotedExpansions.length;
        } else if (isCiYaml) {
          prover = 'sovereign-ci-templates';
          const dialect = ent.name === '.gitlab-ci.yml' ? 'gitlab' : 'actions';
          count = auditSovereignTemplateContent(src, dialect).violations.length;
        }
        if (prover && count > 0) {
          byProver[prover] += count;
          totalFindings += count;
          if (findingsSample.length < 25) findingsSample.push({ prover, file: rel, count });
        }
      } catch {
        crashes += 1;
      }
    }
  }

  return {
    status: 'checked',
    directory: absDir,
    filesScanned,
    crashes,
    totalFindings,
    byProver,
    findingsSample,
  };
}

/**
 * Run deterministic zero-mock calibration across all Sovereign AST/CFG prover
 * rule suites and return exact confusion matrices + Wilson 95% lower bounds.
 */
function calibrateSovereignProvers(options = {}) {
  const suites = options.suites || [...buildCalibrationSuites(), ...buildPythonCalibrationSuites()];
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sov-cal-'));
  const rules = [];
  let totalTp = 0;
  let totalFp = 0;
  let totalTn = 0;
  let totalFn = 0;

  try {
    for (const suite of suites) {
      let tp = 0;
      let fn = 0;
      let tn = 0;
      let fp = 0;

      for (let i = 0; i < suite.positive.length; i += 1) {
        if (evaluateCase(suite, suite.positive[i], tmpBase, i, 'pos')) tp += 1;
        else fn += 1;
      }
      for (let i = 0; i < suite.negative.length; i += 1) {
        if (evaluateCase(suite, suite.negative[i], tmpBase, i, 'neg')) fp += 1;
        else tn += 1;
      }

      const n = tp + fp;
      const precision = n > 0 ? tp / n : null;
      const recall = (tp + fn) > 0 ? tp / (tp + fn) : null;
      const falsePositiveRate = n > 0 ? fp / n : null;
      const lb = wilsonLowerBound(tp, n);
      const controlPair = suite.positive.length > 0 && suite.negative.length > 0 && tp > 0 && fp === 0;
      const meetsSovereign95Bound = Boolean(
        controlPair
        && n >= MIN_CALIBRATED_TRIALS
        && n >= MIN_JUDGED
        && falsePositiveRate !== null
        && falsePositiveRate < MAX_SOVEREIGN_FP_RATE
        && lb !== null
        && lb >= PROVEN_BOUND,
      );

      totalTp += tp;
      totalFp += fp;
      totalTn += tn;
      totalFn += fn;

      rules.push({
        ruleId: suite.ruleId,
        prover: suite.prover,
        positiveCases: suite.positive.length,
        negativeCases: suite.negative.length,
        tp,
        fp,
        tn,
        fn,
        n,
        precision: round4(precision),
        recall: round4(recall),
        falsePositiveRate: round4(falsePositiveRate),
        wilsonLowerBound: round4(lb),
        controlPair,
        meetsSovereign95Bound,
      });
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }

  const provenReadyCount = rules.filter((r) => r.meetsSovereign95Bound).length;
  const externalRealCorpus = scanRealCorpusDirectory(options.realCorpusDir || null, { maxFiles: options.maxFiles });

  return {
    schemaVersion: 1,
    honestyNotice: 'Synthetic control-pair calibration is strictly separated from human-judged field verdicts in website/app/data/rule-standing.json.',
    thresholds: {
      minJudged: MIN_JUDGED,
      minCalibratedTrials: MIN_CALIBRATED_TRIALS,
      provenBound: PROVEN_BOUND,
      warningBound: WARNING_BOUND,
      maxFalsePositiveRate: MAX_SOVEREIGN_FP_RATE,
    },
    provenReadyCount,
    totalRulesCalibrated: rules.length,
    syntheticControlSuite: {
      status: 'checked',
      provenReadyCount,
      totalRules: rules.length,
      totalPositiveCases: totalTp + totalFn,
      totalNegativeCases: totalTn + totalFp,
      totals: { tp: totalTp, fp: totalFp, tn: totalTn, fn: totalFn },
      overallPrecision: round4((totalTp + totalFp) > 0 ? totalTp / (totalTp + totalFp) : null),
      overallRecall: round4((totalTp + totalFn) > 0 ? totalTp / (totalTp + totalFn) : null),
      overallFalsePositiveRate: round4((totalTp + totalFp) > 0 ? totalFp / (totalTp + totalFp) : null),
      rules,
    },
    externalRealCorpus,
  };
}

module.exports = {
  MIN_CALIBRATED_TRIALS,
  MAX_SOVEREIGN_FP_RATE,
  detectUnsafeSqlDdl,
  isSsrfTargetBlocked,
  scanRealCorpusDirectory,
  calibrateSovereignProvers,
};
