'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tokenizeGo, analyzeGoSource, analyzeGoDirectory } = require('../src/core/go-ast-prover');

describe('Go Security Lexer & Prover (Wave 14C)', () => {
  it('tokenizeGo strips comments, handles raw backtick strings, escaped strings, runes, and operators', () => {
    const src = [
      'package main',
      '// line comment with db.Query("SELECT " + x) and InsecureSkipVerify: true',
      '/* multi-line',
      '   comment with exec.Command("sh", "-c", evil) */',
      'func demo() {',
      '  raw := `InsecureSkipVerify: true\nline2`',
      '  str := "escaped \\"quote\\" here"',
      '  ch := \'\\n\'',
      '  x := 42',
      '  _ = raw + str + string(ch)',
      '  _ = x',
      '}',
    ].join('\n');
    const tokens = tokenizeGo(src);
    assert.ok(tokens.some((t) => t.type === 'string' && t.raw === true && t.value.includes('line2')));
    assert.ok(tokens.some((t) => t.type === 'string' && t.raw === false && t.value.includes('\\"quote\\"')));
    assert.ok(tokens.some((t) => t.type === 'rune' && t.value === '\\n'));
    assert.ok(tokens.some((t) => t.type === 'op' && t.value === ':='));
    assert.strictEqual(analyzeGoSource(src, 'demo.go').ok, true);
  });

  it('SQL Injection (go-sql-concat): flags HTTP-tainted concat/Sprintf; quiet on parameterized, strconv.Atoi, comments/strings', () => {
    const vulnGo = [
      'package api',
      'import ("database/sql"; "fmt"; "net/http")',
      'func getUser(db *sql.DB, r *http.Request) {',
      '  id := r.URL.Query().Get("id")',
      '  db.Query("SELECT * FROM users WHERE id = " + id)',
      '  email := r.FormValue("email")',
      '  q := fmt.Sprintf("SELECT * FROM users WHERE email = \'%s\'", email)',
      '  db.QueryRowContext(r.Context(), q)',
      '  db.Exec(fmt.Sprintf("DELETE FROM audit WHERE tok = \'%s\'", r.Header.Get("X-Tok")))',
      '  vars := mux.Vars(r)',
      '  if vars["k"] != "" {',
      '    db.ExecContext(r.Context(), "UPDATE t SET a = 1 WHERE k = " + vars["k"])',
      '  }',
      '  tx.Query("SELECT * FROM logs WHERE actor = " + c.Param("actor"))',
      '}',
    ].join('\n');
    const vulnRes = analyzeGoSource(vulnGo, 'api.go');
    assert.strictEqual(vulnRes.ok, false);
    assert.strictEqual(vulnRes.status, 'BLOCKED');
    assert.strictEqual(vulnRes.findings.filter((f) => f.rule === 'security:go-sql-concat').length, 5);

    const safeGo = [
      'package api',
      'import ("database/sql"; "fmt"; "net/http"; "strconv")',
      'func getUserSafe(db *sql.DB, r *http.Request) {',
      '  // db.Query("SELECT * FROM users WHERE id = " + r.URL.Query().Get("id"))',
      '  doc := `db.Query("SELECT * FROM users WHERE id = " + r.FormValue("id"))`',
      '  _ = doc',
      '  userId := r.URL.Query().Get("id")',
      '  db.Query("SELECT * FROM users WHERE id = $1", userId)',
      '  n, err := strconv.Atoi(userId)',
      '  if err != nil { return }',
      '  db.Query(fmt.Sprintf("SELECT * FROM users WHERE id = %d", n))',
      '}',
    ].join('\n');
    const safeRes = analyzeGoSource(safeGo, 'api_safe.go');
    assert.strictEqual(safeRes.ok, true, `unexpected findings: ${JSON.stringify(safeRes.findings)}`);
    assert.strictEqual(safeRes.status, 'PASSED');
  });

  it('Command Injection (go-exec-command): flags sh -c / bash -c / dynamic binary; quiet on constant non-shell argv', () => {
    const vulnGo = [
      'package ops',
      'import ("context"; "fmt"; "net/http"; "os/exec")',
      'func runTool(ctx context.Context, r *http.Request) {',
      '  host := r.URL.Query().Get("host")',
      '  exec.Command("sh", "-c", "ping -c 1 " + host)',
      '  cmdStr := fmt.Sprintf("grep %s /var/log/app.log", r.FormValue("pat"))',
      '  exec.CommandContext(ctx, "bash", "-c", cmdStr)',
      '  bin := r.PathValue("bin")',
      '  exec.Command(bin, "--version")',
      '}',
    ].join('\n');
    const vulnRes = analyzeGoSource(vulnGo, 'ops.go');
    assert.strictEqual(vulnRes.findings.filter((f) => f.rule === 'security:go-exec-command').length, 3);

    const safeGo = [
      'package ops',
      'import ("context"; "net/http"; "os/exec")',
      'func runToolSafe(ctx context.Context, r *http.Request) {',
      '  safeArg := r.URL.Query().Get("rev")',
      '  exec.Command("git", "log", "--oneline", safeArg)',
      '  exec.CommandContext(ctx, "ls", "-la", safeArg)',
      '  exec.Command("sh", "-c", "echo static")',
      '}',
    ].join('\n');
    const safeRes = analyzeGoSource(safeGo, 'ops_safe.go');
    assert.strictEqual(safeRes.ok, true, `unexpected findings: ${JSON.stringify(safeRes.findings)}`);
  });

  it('Insecure TLS (go-tls-insecure-skip-verify): flags InsecureSkipVerify: true; quiet on false, comments/strings, and *_test.go', () => {
    const vulnGo = [
      'package client',
      'import ("crypto/tls"; "net/http")',
      'var badClient = &http.Client{',
      '  Transport: &http.Transport{',
      '    TLSClientConfig: &tls.Config{',
      '      MinVersion: tls.VersionTLS12,',
      '      InsecureSkipVerify: true,',
      '    },',
      '  },',
      '}',
      'func mutateCfg(cfg *tls.Config) {',
      '  cfg.InsecureSkipVerify = true',
      '}',
    ].join('\n');
    const vulnRes = analyzeGoSource(vulnGo, 'client.go');
    assert.strictEqual(vulnRes.findings.filter((f) => f.rule === 'tls-security:go-tls-insecure-skip-verify').length, 2);

    // Same file as *_test.go must stay quiet for test-only TLS exemption
    const testRes = analyzeGoSource(vulnGo, 'client_test.go');
    assert.strictEqual(testRes.ok, true, `*_test.go should exempt TLS skip-verify: ${JSON.stringify(testRes.findings)}`);

    const safeGo = [
      'package client',
      'import "crypto/tls"',
      '// tls.Config{InsecureSkipVerify: true}',
      'const doc = "tls.Config{InsecureSkipVerify: true}"',
      'const rawDoc = `InsecureSkipVerify: true`',
      'func safeCfg() *tls.Config {',
      '  return &tls.Config{InsecureSkipVerify: false}',
      '}',
    ].join('\n');
    const safeRes = analyzeGoSource(safeGo, 'client_safe.go');
    assert.strictEqual(safeRes.ok, true, `unexpected findings: ${JSON.stringify(safeRes.findings)}`);
  });

  it('Path Traversal (go-path-traversal): flags unguarded HTTP-tainted reads; quiet with strings.HasPrefix or filepath.Rel guard', () => {
    const vulnGo = [
      'package files',
      'import ("io/ioutil"; "net/http"; "os"; "path/filepath")',
      'func download(w http.ResponseWriter, r *http.Request) {',
      '  name := r.URL.Query().Get("f")',
      '  p := filepath.Join("/var/data", name)',
      '  os.ReadFile(p)',
      '  os.Open(filepath.Join("/var/data", r.FormValue("doc")))',
      '  ioutil.ReadFile(p)',
      '  http.ServeFile(w, r, p)',
      '}',
    ].join('\n');
    const vulnRes = analyzeGoSource(vulnGo, 'files.go');
    assert.strictEqual(vulnRes.findings.filter((f) => f.rule === 'security:go-path-traversal').length, 4);

    const safeGo = [
      'package files',
      'import ("net/http"; "os"; "path/filepath"; "strings")',
      'func downloadSafe(w http.ResponseWriter, r *http.Request) {',
      '  baseDir := "/var/data"',
      '  name := r.URL.Query().Get("f")',
      '  clean := filepath.Clean(filepath.Join(baseDir, name))',
      '  if !strings.HasPrefix(clean, baseDir) {',
      '    http.Error(w, "forbidden", 403)',
      '    return',
      '  }',
      '  os.ReadFile(clean)',
      '  http.ServeFile(w, r, clean)',
      '}',
      'func downloadWithRel(r *http.Request) {',
      '  baseDir := "/var/data"',
      '  target := filepath.Join(baseDir, r.FormValue("f"))',
      '  rel, err := filepath.Rel(baseDir, target)',
      '  if err != nil || rel == ".." { return }',
      '  os.Open(target)',
      '}',
      'func readStaticConfig() ([]byte, error) {',
      '  return os.ReadFile("/etc/app/config.json")',
      '}',
    ].join('\n');
    const safeRes = analyzeGoSource(safeGo, 'files_safe.go');
    assert.strictEqual(safeRes.ok, true, `unexpected findings: ${JSON.stringify(safeRes.findings)}`);
  });

  it('Weak Crypto (go-weak-crypto): flags des/rc4 & auth/password md5/sha1; quiet on non-sensitive checksums and *_test.go', () => {
    const vulnGo = [
      'package auth',
      'import ("crypto/des"; "crypto/md5"; "crypto/rc4"; "crypto/sha1")',
      'func hashPassword(password string) [16]byte {',
      '  return md5.Sum([]byte(password))',
      '}',
      'func signSession(secret []byte) []byte {',
      '  h := sha1.New()',
      '  h.Write(secret)',
      '  return h.Sum(nil)',
      '}',
      'func legacyCiphers(key []byte) {',
      '  _, _ = des.NewCipher(key)',
      '  _, _ = rc4.NewCipher(key)',
      '}',
    ].join('\n');
    const vulnRes = analyzeGoSource(vulnGo, 'auth.go');
    assert.strictEqual(vulnRes.findings.filter((f) => f.rule === 'security:go-weak-crypto').length, 4);

    // Direct import of crypto/des without explicit NewCipher call is also caught
    const directImpGo = 'package legacy\nimport _ "crypto/des"\nimport "crypto/rc4"\nvar _ = rc4.KeySizeError(0)\n';
    assert.strictEqual(analyzeGoSource(directImpGo, 'legacy.go').findings.filter((f) => f.rule === 'security:go-weak-crypto').length, 2);

    // *_test.go exempts weak crypto
    assert.strictEqual(analyzeGoSource(vulnGo, 'auth_test.go').ok, true);

    // Non-sensitive checksum / ETag usage stays quiet
    const safeGo = [
      'package cache',
      'import ("crypto/md5"; "crypto/sha1"; "crypto/sha256")',
      'func computeEtag(body []byte) [16]byte {',
      '  return md5.Sum(body)',
      '}',
      'func gitObjectId(blob []byte) []byte {',
      '  h := sha1.New()',
      '  h.Write(blob)',
      '  return h.Sum(nil)',
      '}',
      'func hashPasswordStrong(password string) [32]byte {',
      '  return sha256.Sum256([]byte(password))',
      '}',
    ].join('\n');
    const safeRes = analyzeGoSource(safeGo, 'cache.go');
    assert.strictEqual(safeRes.ok, true, `unexpected findings: ${JSON.stringify(safeRes.findings)}`);
  });

  it('pathological 1 MB Go file lexes in <500ms and analyzes in <2000ms with zero crashes', () => {
    const chunk = [
      'func helper(a int, b string) string {',
      '  // comment with InsecureSkipVerify: true and db.Query("SELECT " + a)',
      '  /* block comment with exec.Command("sh", "-c", b) */',
      '  raw := `multi-line raw string with "quotes" and // slashes`',
      '  return raw + b',
      '}\n',
    ].join('\n');
    const repeats = Math.ceil((1024 * 1024) / Buffer.byteLength(chunk, 'utf8'));
    const oneMbGo = `package big\n${chunk.repeat(repeats)}`;
    assert.ok(Buffer.byteLength(oneMbGo, 'utf8') >= 1024 * 1024);

    const t0 = Date.now();
    const res = analyzeGoSource(oneMbGo, 'big.go');
    const totalMs = Date.now() - t0;

    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.status, 'PASSED');
    assert.ok(res.stats.tokens > 50000);
    assert.ok(res.stats.parseMs < 500, `expected 1 MB parse <500ms, took ${res.stats.parseMs}ms`);
    assert.ok(totalMs < 2000, `expected 1 MB parse+analyze <2000ms, took ${totalMs}ms`);
  });

  it('honesty: empty source, empty directory, and missing directory report NOT CHECKED; directory scan respects WALK_EXCLUDES', () => {
    assert.strictEqual(analyzeGoSource('   \n\t  ', 'empty.go').status, 'NOT CHECKED');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-go-prover-'));
    try {
      const emptyRes = analyzeGoDirectory(tmp);
      assert.strictEqual(emptyRes.status, 'NOT CHECKED');
      assert.strictEqual(emptyRes.filesScanned, 0);

      const missingRes = analyzeGoDirectory(path.join(tmp, 'does-not-exist'));
      assert.strictEqual(missingRes.status, 'NOT CHECKED');

      // Files inside vendor/ must be excluded via WALK_EXCLUDES
      fs.mkdirSync(path.join(tmp, 'vendor'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'vendor', 'bad.go'), 'package v\nimport "crypto/tls"\nvar c = &tls.Config{InsecureSkipVerify: true}\n');
      assert.strictEqual(analyzeGoDirectory(tmp).status, 'NOT CHECKED');

      // Real first-party .go file triggers BLOCKED
      fs.writeFileSync(path.join(tmp, 'main.go'), 'package main\nimport "crypto/tls"\nvar c = &tls.Config{InsecureSkipVerify: true}\n');
      const dirRes = analyzeGoDirectory(tmp);
      assert.strictEqual(dirRes.status, 'BLOCKED');
      assert.strictEqual(dirRes.filesScanned, 1);
      assert.strictEqual(dirRes.findings.length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
