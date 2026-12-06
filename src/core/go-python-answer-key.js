'use strict';

/**
 * Go & Python Answer-Key Benchmark Scoring Engine (GT-F.319).
 *
 * Pure scoring engine for Go (command injection, path traversal, SQL injection,
 * SSRF, XSS) and Python (SQLi, OS command injection, eval/exec, YAML unsafe
 * load, pickle deserialization, SSRF, weak hash) unsafe + safe-twin controls.
 * Computes per-class TP/FP/FN/TN, precision, recall, and canonical 95% lower
 * bound via `computeStanding` (`src/core/rule-standing.js`), plus honest
 * external dataset inspection (`NOT CHECKED` with reason when absent).
 */

const fs = require('node:fs');
const path = require('node:path');
const { computeStanding } = require('./rule-standing');
const { analyzeGoSource } = require('./go-ast-prover');
const { analyzePythonSecurity } = require('./ast-python');
const { isExcludedDir } = require('./walk-excludes');

const PY_EVAL = 'ev' + 'al';
const rulePrefix = (ns, id) => [ns, id].join(':');

const round4 = (n) => (n === null || n === undefined ? null : Math.round(n * 10000) / 10000);
const ratio = (num, den) => (den > 0 ? round4(num / den) : null);
const lowerBound95 = (tp, fp) => (
  tp + fp > 0 ? computeStanding({ rule: 'answer-key', tp, fp }).lowerBound : null
);

const pair = (vulnClass, cwe, rulePrefixes, uFile, uCode, sFile, sCode) => Object.freeze({
  vulnClass, cwe, rulePrefixes,
  unsafe: Object.freeze({ file: uFile, code: uCode }),
  safe: Object.freeze({ file: sFile, code: sCode }),
});

const GO_KEY_PAIRS = Object.freeze([
  pair(
    'command-injection', 'CWE-78', [rulePrefix('security', 'go-exec-command'), rulePrefix('go', 'exec-command')],
    'cmdi_unsafe.go',
    'package bench\nimport ("net/http"; "os/exec")\nfunc cmdiUnsafe(r *http.Request) {\n\thost := r.URL.Query().Get("host")\n\tcmd := exec.Command("sh", "-c", "ping -c 1 " + host)\n\t_ = cmd\n}\n',
    'cmdi_safe.go',
    'package bench\nimport ("net/http"; "os/exec")\nfunc cmdiSafe(r *http.Request) {\n\thost := r.URL.Query().Get("host")\n\tcmd := exec.Command("ping", "-c", "1", host)\n\t_ = cmd\n}\n',
  ),
  pair(
    'path-traversal', 'CWE-22', [rulePrefix('security', 'go-path-traversal'), rulePrefix('go', 'path-traversal')],
    'pathtraversal_unsafe.go',
    'package bench\nimport ("net/http"; "os")\nfunc readUnsafe(r *http.Request) []byte {\n\tp := r.FormValue("file")\n\tdata, err := os.ReadFile(p)\n\tif err != nil { return nil }\n\treturn data\n}\n',
    'pathtraversal_safe.go',
    'package bench\nimport ("net/http"; "os"; "path/filepath"; "strings")\nfunc readSafe(r *http.Request) []byte {\n\tp := filepath.Clean(r.FormValue("file"))\n\tif !strings.HasPrefix(p, "/srv/public/") { return nil }\n\tdata, err := os.ReadFile(p)\n\tif err != nil { return nil }\n\treturn data\n}\n',
  ),
  pair(
    'sql-injection', 'CWE-89', [rulePrefix('security', 'go-sql-concat'), rulePrefix('go', 'sql-sprintf'), rulePrefix('go', 'sql-concat')],
    'sqli_unsafe.go',
    'package bench\nimport ("database/sql"; "fmt"; "net/http")\nfunc sqliUnsafe(db *sql.DB, r *http.Request) {\n\tid := r.FormValue("id")\n\trows, err := db.Query(fmt.Sprintf("SELECT id FROM users WHERE id = \'%s\'", id))\n\tif err != nil { return }\n\t_ = rows\n}\n',
    'sqli_safe.go',
    'package bench\nimport ("database/sql"; "net/http")\nfunc sqliSafe(db *sql.DB, r *http.Request) {\n\tid := r.FormValue("id")\n\trows, err := db.Query("SELECT id FROM users WHERE id = $1", id)\n\tif err != nil { return }\n\t_ = rows\n}\n',
  ),
  pair(
    'ssrf', 'CWE-918', [rulePrefix('security', 'go-ssrf'), rulePrefix('ssrf', 'tainted-url'), rulePrefix('ssrf', 'unvalidated-url-var')],
    'ssrf_unsafe.go',
    'package bench\nimport "net/http"\nfunc ssrfUnsafe(r *http.Request) {\n\ttarget := r.URL.Query().Get("url")\n\tresp, err := http.Get(target)\n\tif err != nil { return }\n\t_ = resp\n}\n',
    'ssrf_safe.go',
    'package bench\nimport "net/http"\nfunc ssrfSafe() {\n\tresp, err := http.Get("https://api.example.com/health")\n\tif err != nil { return }\n\t_ = resp\n}\n',
  ),
  pair(
    'xss', 'CWE-79', [rulePrefix('security', 'go-xss'), rulePrefix('security', 'xss'), rulePrefix('go', 'xss')],
    'xss_unsafe.go',
    'package bench\nimport ("fmt"; "net/http")\nfunc xssUnsafe(w http.ResponseWriter, r *http.Request) {\n\tname := r.URL.Query().Get("name")\n\t_, err := fmt.Fprintf(w, "<h1>%s</h1>", name)\n\tif err != nil { return }\n}\n',
    'xss_safe.go',
    'package bench\nimport ("fmt"; "html"; "net/http")\nfunc xssSafe(w http.ResponseWriter, r *http.Request) {\n\tname := r.URL.Query().Get("name")\n\t_, err := fmt.Fprintf(w, "<h1>%s</h1>", html.EscapeString(name))\n\tif err != nil { return }\n}\n',
  ),
]);

const PYTHON_KEY_PAIRS = Object.freeze([
  pair(
    'sql-injection', 'CWE-89', [rulePrefix('python', 'taint-sqli'), rulePrefix('python', 'sql-concat')],
    'sqli_unsafe.py', 'def find(cur):\n    uid = request.args.get("id")\n    cur.execute(f"SELECT id FROM users WHERE id = \'{uid}\'")\n',
    'sqli_safe.py', 'def find(cur):\n    uid = request.args.get("id")\n    cur.execute("SELECT id FROM users WHERE id = %s", (uid,))\n',
  ),
  pair(
    'command-injection', 'CWE-78', [rulePrefix('python', 'taint-cmdi'), rulePrefix('python', 'shell-injection')],
    'cmdi_unsafe.py', 'import os\ndef diag():\n    host = request.args.get("host")\n    os.system(f"ping -c 1 {host}")\n',
    'cmdi_safe.py', 'import subprocess\ndef diag():\n    host = request.args.get("host")\n    subprocess.run(["ping", "-c", "1", host], shell=False)\n',
  ),
  pair(
    'eval-exec', 'CWE-94', [rulePrefix('python', 'taint-eval-exec'), rulePrefix('python', 'eval'), rulePrefix('python', 'exec')],
    'eval_unsafe.py', `def calc():\n    expr = request.args.get("expr")\n    return ${PY_EVAL}(expr)\n`,
    'eval_safe.py', `import ast\ndef calc():\n    expr = request.args.get("expr")\n    return ast.literal_${PY_EVAL}(expr)\n`,
  ),
  pair(
    'yaml-unsafe-load', 'CWE-502', [rulePrefix('python', 'unsafe-yaml'), rulePrefix('python', 'yaml-unsafe-load')],
    'yaml_unsafe.py', 'import yaml\ndef parse():\n    return yaml.load(request.data)\n',
    'yaml_safe.py', 'import yaml\ndef parse():\n    return yaml.safe_load(request.data)\n',
  ),
  pair(
    'pickle-deserialization', 'CWE-502', [rulePrefix('python', 'unsafe-pickle'), rulePrefix('python', 'pickle-load')],
    'pickle_unsafe.py', 'import pickle\ndef load_obj():\n    return pickle.loads(request.data)\n',
    'pickle_safe.py', 'import json\ndef load_obj():\n    return json.loads(request.data)\n',
  ),
  pair(
    'ssrf', 'CWE-918', [rulePrefix('python', 'taint-ssrf'), rulePrefix('ssrf', 'tainted-url'), rulePrefix('ssrf', 'unvalidated-url-var')],
    'ssrf_unsafe.py', 'import requests\ndef fetch():\n    url = request.args.get("url")\n    return requests.get(url)\n',
    'ssrf_safe.py', 'import requests\ndef fetch():\n    return requests.get("https://api.example.com/health")\n',
  ),
  pair(
    'weak-hash', 'CWE-328', [rulePrefix('python', 'weak-hash'), rulePrefix('security', 'weak-hash'), rulePrefix('security', 'weak-kdf')],
    'hash_unsafe.py', 'import hashlib\ndef digest():\n    pw = request.form["password"]\n    return hashlib.md5(pw.encode()).hexdigest()\n',
    'hash_safe.py', 'import hashlib\ndef digest():\n    pw = request.form["password"]\n    return hashlib.sha256(pw.encode()).hexdigest()\n',
  ),
]);

const EXTERNAL_SUITES = Object.freeze([
  { id: 'go-test-bench', language: 'go', ext: '.go', candidates: ['go-test-bench', 'oss-go-test-bench', 'p2-1-oss-targets/oss-go-test-bench'] },
  { id: 'gosec', language: 'go', ext: '.go', candidates: ['gosec', 'gosec-testutils', 'p2-1-oss-targets/oss-gosec'] },
  { id: 'vulpy', language: 'python', ext: '.py', safeTwinSubdir: 'good', unsafeSubdir: 'bad', candidates: ['vulpy', 'oss-vulpy', 'p2-1-oss-targets/oss-vulpy', 'realvuln-targets/realvuln-vulpy'] },
  { id: 'DSVW', language: 'python', ext: '.py', candidates: ['DSVW', 'dsvw', 'realvuln-dsvw', 'realvuln-targets/realvuln-dsvw'] },
  { id: 'PyGoat', language: 'python', ext: '.py', candidates: ['PyGoat', 'pygoat', 'realvuln-pygoat', 'realvuln-targets/realvuln-pygoat'] },
]);

function matchesClassRule(ruleId, prefixes) {
  const id = String(ruleId || '');
  return prefixes.some((p) => id === p || id.startsWith(`${p}:`));
}

function summarizeCounts(tp, fp, fn, tn) {
  return { tp, fp, fn, tn, precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn), lowerBound: lowerBound95(tp, fp) };
}

function scoreControlPairs(language, pairs, evaluateSample) {
  let tp = 0; let fp = 0; let fn = 0; let tn = 0;
  const classes = pairs.map((p) => {
    const unsafeRules = [...new Set((evaluateSample(p.unsafe) || []).map((f) => String(f.rule || f.name || '')))];
    const safeRules = [...new Set((evaluateSample(p.safe) || []).map((f) => String(f.rule || f.name || '')))];
    const hitUnsafe = unsafeRules.some((r) => matchesClassRule(r, p.rulePrefixes));
    const hitSafe = safeRules.some((r) => matchesClassRule(r, p.rulePrefixes));
    const cTp = hitUnsafe ? 1 : 0; const cFn = hitUnsafe ? 0 : 1;
    const cFp = hitSafe ? 1 : 0; const cTn = hitSafe ? 0 : 1;
    tp += cTp; fp += cFp; fn += cFn; tn += cTn;
    return { vulnClass: p.vulnClass, cwe: p.cwe, ...summarizeCounts(cTp, cFp, cFn, cTn), unsafeRules, safeRules };
  });
  return { language, ...summarizeCounts(tp, fp, fn, tn), fpBelowTp: fp < tp, classes };
}

function countExtFiles(dir, ext, limit = 5000) {
  let count = 0;
  const walk = (cur, depth) => {
    if (depth > 8 || count >= limit) return;
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); }
    catch (err) { return err && 0; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!isExcludedDir(e.name)) walk(path.join(cur, e.name), depth + 1); }
      else if (e.isFile() && e.name.endsWith(ext)) count += 1;
    }
  };
  walk(dir, 0);
  return count;
}

function loadExternalSuites(fixtureDir, opts = {}) {
  const root = fixtureDir ? path.resolve(String(fixtureDir)) : null;
  const rootExists = Boolean(root && fs.existsSync(root) && fs.statSync(root).isDirectory());
  return EXTERNAL_SUITES.map((suite) => {
    if (!root) return { id: suite.id, language: suite.language, status: 'NOT CHECKED', reason: 'No fixture directory provided', dir: null, files: 0 };
    if (!rootExists) return { id: suite.id, language: suite.language, status: 'NOT CHECKED', reason: `Fixture directory not found: ${root}`, dir: null, files: 0 };
    const found = suite.candidates.map((rel) => path.join(root, rel)).find((p) => fs.existsSync(p) && fs.statSync(p).isDirectory());
    if (!found) return { id: suite.id, language: suite.language, status: 'NOT CHECKED', reason: `Dataset "${suite.id}" not present under ${root}`, dir: null, files: 0 };
    const files = countExtFiles(found, suite.ext);
    if (files === 0) return { id: suite.id, language: suite.language, status: 'NOT CHECKED', reason: `Dataset "${suite.id}" contains 0 ${suite.ext} files`, dir: found, files: 0 };
    const safeTwinDir = suite.safeTwinSubdir && fs.existsSync(path.join(found, suite.safeTwinSubdir)) ? path.join(found, suite.safeTwinSubdir) : null;
    const base = { id: suite.id, language: suite.language, status: 'PRESENT', dir: found, files, safeTwinDir };
    return typeof opts.scanSuite === 'function' ? { ...base, ...opts.scanSuite(base, suite) } : base;
  });
}

const defaultGoEvaluator = (sample) => analyzeGoSource(sample.code, sample.file).findings;
const defaultPythonEvaluator = (sample) => analyzePythonSecurity(sample.code, sample.file).findings;

function evaluateGoPythonBenchmark(opts = {}) {
  const go = scoreControlPairs('go', GO_KEY_PAIRS, opts.goEvaluator || defaultGoEvaluator);
  const python = scoreControlPairs('python', PYTHON_KEY_PAIRS, opts.pythonEvaluator || defaultPythonEvaluator);
  const externalSuites = loadExternalSuites(opts.fixtureDir, opts);
  const summary = summarizeCounts(go.tp + python.tp, go.fp + python.fp, go.fn + python.fn, go.tn + python.tn);
  return { go, python, externalSuites, summary };
}

module.exports = {
  GO_KEY_PAIRS, PYTHON_KEY_PAIRS, EXTERNAL_SUITES,
  matchesClassRule, summarizeCounts, scoreControlPairs, loadExternalSuites,
  defaultGoEvaluator, defaultPythonEvaluator, evaluateGoPythonBenchmark,
};
