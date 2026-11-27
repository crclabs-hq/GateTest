/**
 * Go & `gosec` Competitor Bake-Off Track (`benchmarks/bakeoff-go-track.mjs`).
 *
 * Builds a self-contained 10-file Go benchmark corpus (5 vulnerable controls +
 * 5 hardened negative controls) and compares GateTest's Go AST prover against
 * `gosec` with strict four-state honesty: any unavailable analyzer or binary
 * is reported as `status: 'NOT CHECKED'` rather than faking a pass.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROVER_PATH = path.resolve(HERE, '../src/core/go-ast-prover.js');
const DEFAULT_TIMEOUT_MS = 30000;

export const GO_VULN_FILES = Object.freeze([
  'vuln/sql_concat.go',
  'vuln/cmd_exec.go',
  'vuln/tls_insecure.go',
  'vuln/path_traversal.go',
  'vuln/weak_crypto_des.go',
]);

export const GO_CLEAN_FILES = Object.freeze([
  'clean/sql_param.go',
  'clean/cmd_literal.go',
  'clean/tls_strict.go',
  'clean/path_guarded.go',
  'clean/crypto_sha256_test.go',
]);

const CORPUS_SOURCES = Object.freeze({
  'go.mod': `module example.com/gatetest-go-bakeoff\n\ngo 1.22\n`,
  'vuln/sql_concat.go': `package vuln\n\nimport (\n\t"database/sql"\n\t"net/http"\n)\n\nfunc HandleSQLConcat(db *sql.DB, r *http.Request) (*sql.Rows, error) {\n\tuserID := r.URL.Query().Get("id")\n\tquery := "SELECT id, email FROM users WHERE id = " + userID\n\treturn db.Query(query)\n}\n`,
  'vuln/cmd_exec.go': `package vuln\n\nimport (\n\t"net/http"\n\t"os/exec"\n)\n\nfunc HandleCmdExec(r *http.Request) ([]byte, error) {\n\tdir := r.URL.Query().Get("dir")\n\treturn exec.Command("sh", "-c", "ls -la "+dir).CombinedOutput()\n}\n`,
  'vuln/tls_insecure.go': `package vuln\n\nimport (\n\t"crypto/tls"\n\t"net/http"\n)\n\nfunc NewInsecureClient() *http.Client {\n\ttr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}\n\treturn &http.Client{Transport: tr}\n}\n`,
  'vuln/path_traversal.go': `package vuln\n\nimport (\n\t"net/http"\n\t"os"\n\t"path/filepath"\n)\n\nfunc HandlePathTraversal(r *http.Request) ([]byte, error) {\n\tname := r.URL.Query().Get("file")\n\treturn os.ReadFile(filepath.Join("/srv/uploads", name))\n}\n`,
  'vuln/weak_crypto_des.go': `package vuln\n\nimport "crypto/des"\n\nfunc EncryptLegacyDES(key, src []byte) ([]byte, error) {\n\tblock, err := des.NewCipher(key)\n\tif err != nil {\n\t\treturn nil, err\n\t}\n\tdst := make([]byte, len(src))\n\tblock.Encrypt(dst, src)\n\treturn dst, nil\n}\n`,
  'clean/sql_param.go': `package clean\n\nimport (\n\t"database/sql"\n\t"net/http"\n)\n\nfunc FetchUserParam(db *sql.DB, r *http.Request) (*sql.Rows, error) {\n\tuserID := r.URL.Query().Get("id")\n\treturn db.Query("SELECT id, email FROM users WHERE id = $1", userID)\n}\n`,
  'clean/cmd_literal.go': `package clean\n\nimport "os/exec"\n\nfunc GitStatusLiteral() ([]byte, error) {\n\treturn exec.Command("git", "status").Output()\n}\n`,
  'clean/tls_strict.go': `package clean\n\nimport (\n\t"crypto/tls"\n\t"net/http"\n)\n\nfunc NewStrictClient() *http.Client {\n\ttr := &http.Transport{\n\t\tTLSClientConfig: &tls.Config{InsecureSkipVerify: false, MinVersion: tls.VersionTLS13},\n\t}\n\treturn &http.Client{Transport: tr}\n}\n`,
  'clean/path_guarded.go': `package clean\n\nimport (\n\t"errors"\n\t"net/http"\n\t"os"\n\t"path/filepath"\n\t"strings"\n)\n\nfunc ReadSafeFile(r *http.Request) ([]byte, error) {\n\tconst baseDir = "/srv/uploads"\n\tname := r.URL.Query().Get("file")\n\tcleanPath := filepath.Clean(filepath.Join(baseDir, name))\n\tif !strings.HasPrefix(cleanPath, baseDir+string(filepath.Separator)) {\n\t\treturn nil, errors.New("path outside base directory")\n\t}\n\treturn os.ReadFile(cleanPath)\n}\n`,
  'clean/crypto_sha256_test.go': `package clean\n\nimport (\n\t"crypto/sha256"\n\t"testing"\n)\n\nfunc TestSha256Digest(t *testing.T) {\n\tsum := sha256.Sum256([]byte("gatetest-control-payload"))\n\tif len(sum) != sha256.Size {\n\t\tt.Fatalf("unexpected digest length: %d", len(sum))\n\t}\n}\n`,
});

function sanitizeReason(text) {
  return String(text || 'execution failed')
    .replace(/\/(?:private\/)?(?:tmp|Users|home|var\/folders|opt|usr)\/[^\s"'`]+/g, '<redacted-path>')
    .slice(0, 240);
}

function normalizeFindingFile(rawPath, targetDir) {
  if (!rawPath) return '';
  const str = String(rawPath);
  const rel = path.isAbsolute(str) && targetDir ? path.relative(targetDir, str) : str;
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

function scoreFindings(findings, targetDir, vulnFiles, cleanFiles) {
  const vulnSet = new Set(vulnFiles);
  const cleanSet = new Set(cleanFiles);
  const vulnBase = new Map(vulnFiles.map((f) => [path.basename(f), f]));
  const cleanBase = new Map(cleanFiles.map((f) => [path.basename(f), f]));
  const matchedVuln = new Set();
  const matchedClean = new Set();

  for (const item of findings) {
    const rawPath = item && (item.file || item.filePath || item.path || '');
    const norm = normalizeFindingFile(rawPath, targetDir);
    if (!norm) continue;
    const base = path.basename(norm);
    if (vulnSet.has(norm)) matchedVuln.add(norm);
    else if (cleanSet.has(norm)) matchedClean.add(norm);
    else if (vulnBase.has(base) && !cleanBase.has(base)) matchedVuln.add(vulnBase.get(base));
    else if (cleanBase.has(base) && !vulnBase.has(base)) matchedClean.add(cleanBase.get(base));
  }

  const truePositives = matchedVuln.size;
  const falsePositives = matchedClean.size;
  return {
    findings: findings.length,
    truePositives,
    falsePositives,
    vulnerableTotal: vulnFiles.length,
    cleanTotal: cleanFiles.length,
    recall: vulnFiles.length > 0 ? Number((truePositives / vulnFiles.length).toFixed(4)) : 0,
    falsePositiveRate: cleanFiles.length > 0 ? Number((falsePositives / cleanFiles.length).toFixed(4)) : 0,
  };
}

function makeNotCheckedTrack(tool, reason, reasonCode, vulnFiles, cleanFiles, durationMs = 0) {
  return {
    tool,
    status: 'NOT CHECKED',
    reason,
    reasonCode,
    findings: 0,
    truePositives: 0,
    falsePositives: 0,
    vulnerableTotal: vulnFiles.length,
    cleanTotal: cleanFiles.length,
    durationMs,
  };
}

export function buildGoControlCorpus(rootDir) {
  const dest = path.resolve(rootDir);
  fs.mkdirSync(path.join(dest, 'vuln'), { recursive: true });
  fs.mkdirSync(path.join(dest, 'clean'), { recursive: true });
  for (const [relPath, source] of Object.entries(CORPUS_SOURCES)) {
    fs.writeFileSync(path.join(dest, relPath), source, 'utf8');
  }
  return {
    rootDir: dest,
    vulnerableFiles: [...GO_VULN_FILES],
    cleanFiles: [...GO_CLEAN_FILES],
    totalFiles: GO_VULN_FILES.length + GO_CLEAN_FILES.length,
  };
}

export function runGateTestGoTrack(targetDir, opts = {}) {
  const vulnFiles = opts.vulnerableFiles || GO_VULN_FILES;
  const cleanFiles = opts.cleanFiles || GO_CLEAN_FILES;
  let analyzer = typeof opts.analyzeGoDirectory === 'function'
    ? opts.analyzeGoDirectory
    : (typeof opts.analyzer === 'function' ? opts.analyzer : null);

  if (!analyzer) {
    const proverPath = opts.proverPath || DEFAULT_PROVER_PATH;
    try {
      const mod = require(proverPath);
      if (mod && typeof mod.analyzeGoDirectory === 'function') analyzer = mod.analyzeGoDirectory;
    } catch (err) {
      if (err && err.code === 'MODULE_NOT_FOUND') {
        return makeNotCheckedTrack('gatetest-go', 'go-ast-prover not present in checkout', 'prover-not-present', vulnFiles, cleanFiles);
      }
      return makeNotCheckedTrack('gatetest-go', sanitizeReason(err && err.message), 'prover-load-error', vulnFiles, cleanFiles);
    }
  }

  if (!analyzer) {
    return makeNotCheckedTrack('gatetest-go', 'analyzeGoDirectory export missing from go-ast-prover', 'prover-not-present', vulnFiles, cleanFiles);
  }

  const t0 = Date.now();
  try {
    const raw = analyzer(targetDir);
    const durationMs = Date.now() - t0;
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.findings) ? raw.findings : []);
    return { tool: 'gatetest-go', status: 'EXECUTED', ...scoreFindings(list, targetDir, vulnFiles, cleanFiles), durationMs };
  } catch (err) {
    return makeNotCheckedTrack('gatetest-go', sanitizeReason(err && err.message), 'analyzer-error', vulnFiles, cleanFiles, Date.now() - t0);
  }
}

export function runGosecTrack(targetDir, opts = {}) {
  const vulnFiles = opts.vulnerableFiles || GO_VULN_FILES;
  const cleanFiles = opts.cleanFiles || GO_CLEAN_FILES;
  const bin = opts.gosecBin || 'gosec';
  const timeout = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const execImpl = opts.execFileSyncImpl || execFileSync;

  const t0 = Date.now();
  let stdout = '';
  try {
    stdout = execImpl(bin, ['-fmt=json', './...'], {
      cwd: targetDir, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return makeNotCheckedTrack('gosec', 'gosec binary not installed in offline environment', 'binary-not-installed', vulnFiles, cleanFiles, 0);
    }
    if (err && (err.status === 1 || err.status === 0) && err.stdout) {
      stdout = String(err.stdout);
    } else if (err && (err.code === 'ETIMEDOUT' || err.killed)) {
      return makeNotCheckedTrack('gosec', `gosec timed out after ${timeout}ms`, 'timeout', vulnFiles, cleanFiles, Date.now() - t0);
    } else {
      const msg = sanitizeReason((err && (err.stderr || err.message)) || 'gosec execution failed');
      return makeNotCheckedTrack('gosec', msg, 'execution-failed', vulnFiles, cleanFiles, Date.now() - t0);
    }
  }

  const durationMs = Date.now() - t0;
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || '{}'));
  } catch {
    return makeNotCheckedTrack('gosec', 'gosec produced non-JSON output', 'invalid-json', vulnFiles, cleanFiles, durationMs);
  }
  const issues = Array.isArray(parsed && parsed.Issues) ? parsed.Issues : [];
  return { tool: 'gosec', status: 'EXECUTED', ...scoreFindings(issues, targetDir, vulnFiles, cleanFiles), durationMs };
}

export function runGoBakeoffComparison(opts = {}) {
  const vulnFiles = opts.vulnerableFiles || GO_VULN_FILES;
  const cleanFiles = opts.cleanFiles || GO_CLEAN_FILES;
  const startedAt = Date.now();
  const corpus = { vulnerableCount: vulnFiles.length, cleanCount: cleanFiles.length, totalFiles: vulnFiles.length + cleanFiles.length };

  if (opts.dryRun) {
    const reason = 'dry-run mode (scans skipped)';
    return {
      track: 'go-vs-gosec',
      corpus,
      gatetest: makeNotCheckedTrack('gatetest-go', reason, 'dry-run', vulnFiles, cleanFiles, 0),
      gosec: makeNotCheckedTrack('gosec', reason, 'dry-run', vulnFiles, cleanFiles, 0),
      durationMs: Date.now() - startedAt,
    };
  }

  let ownedTempDir = null;
  const targetDir = opts.targetDir
    ? path.resolve(opts.targetDir)
    : (ownedTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-go-bakeoff-')));
  try {
    if (ownedTempDir || opts.buildCorpus === true) buildGoControlCorpus(targetDir);
    const gatetest = runGateTestGoTrack(targetDir, { ...opts, vulnerableFiles: vulnFiles, cleanFiles });
    const gosec = runGosecTrack(targetDir, { ...opts, vulnerableFiles: vulnFiles, cleanFiles });
    return { track: 'go-vs-gosec', corpus, gatetest, gosec, durationMs: Date.now() - startedAt };
  } finally {
    if (ownedTempDir) fs.rmSync(ownedTempDir, { recursive: true, force: true });
  }
}
