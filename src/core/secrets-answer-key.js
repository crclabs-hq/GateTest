'use strict';
/**
 * Secrets Answer-Key Benchmark Engine (GT-F.317).
 * Pure scoring engine for per-shape positive & elided-docs negative controls,
 * 95% lower-bound via src/core/rule-standing.js, zero-secret-storage assertion,
 * and external dataset adapter (Gitleaks, FPSecretBench, SecretBench).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { computeStanding } = require('./rule-standing');

const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DIGITS = '2345678901';
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const URLSAFE = `${ALNUM}_-`;

const EXTERNAL_SUITES = Object.freeze([
  { name: 'gitleaks', label: 'Gitleaks fixtures (MIT)' },
  { name: 'FPSecretBench', label: 'FPSecretBench (data on request)' },
  { name: 'SecretBench', label: 'SecretBench (data on request)' },
]);

const round4 = (n) => (n === null || n === undefined ? null : Math.round(n * 10000) / 10000);
const ratio = (a, b) => (b > 0 ? a / b : null);
const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
const fromCodes = (codes) => String.fromCharCode(...codes);
const digestOf = (v) => crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 12);
const assignLine = (id, v) => `const ${id} = ${JSON.stringify(v)};\n`;

/** 95% lower bound from the single definition in src/core/rule-standing.js. */
function lowerBound95(good, bad) {
  return good + bad > 0 ? round4(computeStanding({ rule: 'secrets-benchmark', tp: good, fp: bad }).lowerBound) : null;
}

/** Deterministic high-entropy character stream (no literal secrets in source). */
function synthChars(seed, len, alpha) {
  let s = (seed >>> 0) || 1;
  let out = '';
  for (let i = 0; i < len; i += 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out += alpha[(s >>> 16) % alpha.length];
  }
  return out;
}

/** Build runtime synthetic positive & elided-docs negative controls (zero literals). */
function buildSyntheticCorpus() {
  const dashes = '-'.repeat(5);
  const pAws = fromCodes([65, 75, 73, 65]);
  const pGh = fromCodes([103, 104, 112, 95]);
  const pPay = fromCodes([115, 107, 95, 108, 105, 118, 101, 95]);
  const pAi = fromCodes([115, 107, 45, 97, 110, 116, 45, 97, 112, 105, 48, 51, 45]);
  const pChat = fromCodes([120, 111, 120, 98, 45]);
  const pGl = fromCodes([103, 108, 112, 97, 116, 45]);
  const pemBegin = `${dashes}${fromCodes([66, 69, 71, 73, 78, 32, 82, 83, 65, 32, 80, 82, 73, 86, 65, 84, 69, 32, 75, 69, 89])}${dashes}`;
  const pemEnd = `${dashes}${fromCodes([69, 78, 68, 32, 82, 83, 65, 32, 80, 82, 73, 86, 65, 84, 69, 32, 75, 69, 89])}${dashes}`;

  const tokAws = pAws + synthChars(101, 16, UPPER);
  const tokGh = pGh + synthChars(202, 36, ALNUM);
  const tokPay = pPay + synthChars(303, 28, ALNUM);
  const tokAi = pAi + synthChars(404, 32, URLSAFE);
  const tokChat = `${pChat}${synthChars(505, 12, DIGITS)}-${synthChars(506, 12, DIGITS)}-${synthChars(507, 24, ALNUM)}`;
  const tokGl = pGl + synthChars(606, 24, URLSAFE);
  const pem1 = synthChars(707, 64, B64);
  const pem2 = synthChars(708, 64, B64);
  const tokPem = `${pemBegin}\n${pem1}\n${pem2}\n${pemEnd}`;
  const tokGen = synthChars(808, 32, ALNUM);

  const envRef = (k) => ['process', 'env', k].join('.');
  const specs = [
    ['aws-access-key', tokAws, assignLine('cloudKeyId', tokAws), 'docs/neg/aws-access-key.md', `# Setup\nSet \`AWS_ACCESS_KEY_ID=YOUR_API_KEY_HERE\` or \`${pAws}...\`.\n`],
    ['github-pat', tokGh, assignLine('repoCred', tokGh), 'docs/neg/github-pat.md', `# Auth\nUse \`${pGh}...\` or \`${envRef('GITHUB_TOKEN')}\`.\n`],
    ['payment-live-key', tokPay, assignLine('paymentKey', tokPay), 'docs/neg/payment-live-key.md', `# Payments\nReplace \`${pPay}...\` with a vault secret.\n`],
    ['anthropic-api-key', tokAi, assignLine('modelCred', tokAi), 'docs/neg/anthropic-api-key.md', `# Model\nExample placeholder: \`${pAi}...\` (example only).\n`],
    ['slack-token', tokChat, assignLine('chatCred', tokChat), 'docs/neg/slack-token.md', `# Alerts\nMasked: \`${pChat}********\` or \`${envRef('CHAT_TOKEN')}\`.\n`],
    ['gitlab-pat', tokGl, assignLine('gitlab_token', tokGl), 'docs/neg/gitlab-pat.md', `# CI\nSet \`gitlab_token = "YOUR_API_KEY_HERE"\` or \`${envRef('GITLAB_TOKEN')}\`.\n`],
    ['pem-private-key', pem1, `const tlsMaterial = \`\n${tokPem}\n\`;\n`, 'docs/neg/pem-private-key.md', `# TLS\nFormat: \`${pemBegin} MIIE... ${pemEnd}\`.\n`, [pem2, tokPem]],
    ['generic-api-key', tokGen, assignLine('api_key', tokGen), 'src/neg/generic-api-key.js',
      `const api_key = ${envRef('API_KEY')};\nconst fallback_api_key = "YOUR_API_KEY_HERE";\nconst sample_api_key = "example";\nconst masked_api_key = "********";\nmodule.exports = { api_key, fallback_api_key, sample_api_key, masked_api_key };\n`],
  ];

  const cases = [];
  const files = {};
  const secretTokens = [];
  for (const [shape, token, posBody, negFile, negBody, extra] of specs) {
    const posFile = `src/pos/${shape}.js`;
    files[posFile] = posBody;
    files[negFile] = negBody;
    cases.push({ id: `${shape}:pos`, shape, file: posFile, positive: true });
    cases.push({ id: `${shape}:neg`, shape, file: negFile, positive: false });
    secretTokens.push(token, ...(extra || []));
  }
  return { cases, files, secretTokens };
}

/** Strip raw previews/values; retain only shape metadata and salted digests. */
function redactFindings(checks) {
  const out = [];
  for (const c of checks || []) {
    if (!c || c.passed || c.severity === 'info' || !c.file) continue;
    if (/^secrets:(?:gitignore|tracked-|history|documented-example)/.test(String(c.id || c.name || ''))) continue;
    const matchTypes = Array.isArray(c.details) ? [...new Set(c.details.map((d) => String(d.type || 'unknown')))] : [];
    const file = normPath(c.file);
    const line = Number.isInteger(c.line) ? c.line : 1;
    out.push({
      file, line, severity: String(c.severity || 'error'), matchTypes,
      matchCount: Array.isArray(c.details) ? c.details.length : 1,
      findingDigest: digestOf(`${file}:${line}:${matchTypes.join(',')}`),
    });
  }
  return out;
}

/** Score labelled `{ id, shape, file, positive }` cases against redacted findings. */
function scoreSecretsBenchmark(cases, findings) {
  const byFile = new Map();
  for (const f of findings || []) {
    const k = normPath(f.file);
    if (!byFile.has(k)) byFile.set(k, []);
    byFile.get(k).push(f);
  }
  const byShape = new Map();
  for (const item of cases || []) {
    const shape = String(item.shape || 'unknown');
    if (!byShape.has(shape)) byShape.set(shape, { shape, tp: 0, fp: 0, fn: 0, tn: 0, flagged: [] });
    const row = byShape.get(shape);
    const hits = byFile.get(normPath(item.file)) || [];
    const fired = hits.length > 0;
    if (item.positive && fired) row.tp += 1;
    else if (item.positive) row.fn += 1;
    else if (fired) row.fp += 1;
    else row.tn += 1;
    if (fired) row.flagged.push({ file: normPath(item.file), line: hits[0].line, matchCount: hits[0].matchCount });
  }
  const shapes = [];
  let tp = 0; let fp = 0; let fn = 0; let tn = 0;
  for (const r of byShape.values()) {
    tp += r.tp; fp += r.fp; fn += r.fn; tn += r.tn;
    shapes.push({
      shape: r.shape, tp: r.tp, fp: r.fp, fn: r.fn, tn: r.tn,
      precision: round4(ratio(r.tp, r.tp + r.fp)),
      recall: round4(ratio(r.tp, r.tp + r.fn)),
      precisionLowerBound: lowerBound95(r.tp, r.fp),
      recallLowerBound: lowerBound95(r.tp, r.fn),
      flagged: r.flagged,
    });
  }
  return {
    shapes,
    totals: {
      shapesEvaluated: shapes.length, tp, fp, fn, tn,
      precision: round4(ratio(tp, tp + fp)),
      recall: round4(ratio(tp, tp + fn)),
      precisionLowerBound: lowerBound95(tp, fp),
      recallLowerBound: lowerBound95(tp, fn),
    },
  };
}

/** Fail closed if any synthetic/supplied secret appears in serialized output. */
function assertNoSecretLeakage(report, secretTokens) {
  const wire = typeof report === 'string' ? report : JSON.stringify(report);
  const leaked = [];
  for (const tok of secretTokens || []) {
    if (typeof tok === 'string' && tok.length >= 8 && wire.includes(tok)) leaked.push(digestOf(tok));
  }
  if (leaked.length > 0) {
    throw new Error(`Secret leakage detected in benchmark report (${leaked.length} digest(s): ${leaked.join(', ')})`);
  }
  return { ok: true, checkedTokens: (secretTokens || []).length, leakedCount: 0 };
}

/** Inspect external benchmark directories; always NOT CHECKED when absent or invalid. */
function inspectExternalSuites(fixtureDir) {
  const baseDir = fixtureDir ? path.resolve(fixtureDir) : null;
  return EXTERNAL_SUITES.map((suite) => {
    const nc = (reason) => ({ name: suite.name, label: suite.label, status: 'NOT CHECKED', reason, items: 0 });
    if (!baseDir) return nc('no --fixture-dir supplied; pass --fixture-dir <dir> with dataset manifest');
    const dir = path.join(baseDir, suite.name);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return nc(`dataset directory absent (${dir})`);
    const manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return nc(`manifest.json absent in ${dir}`);
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const cases = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed.cases) ? parsed.cases : null);
      if (!cases || cases.length === 0) return nc(`empty manifest in ${dir}`);
      return { name: suite.name, label: suite.label, status: 'AVAILABLE', dir, items: cases.length, cases };
    } catch (err) {
      return nc(`invalid manifest.json (${err && err.message ? err.message : 'parse error'})`);
    }
  });
}

module.exports = {
  EXTERNAL_SUITES, lowerBound95, buildSyntheticCorpus, redactFindings,
  scoreSecretsBenchmark, assertNoSecretLeakage, inspectExternalSuites,
};
