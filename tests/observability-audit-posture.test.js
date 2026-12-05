'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { OBSERVABILITY_PREDICATE_TYPE, auditObservabilityPosture, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/observability-audit-posture');

const CLI = path.resolve(__dirname, '../bin/gatetest-log-audit.js');
const withTmp = (fn) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-obs-posture-')); try { return fn(d); } finally { fs.rmSync(d, { recursive: true, force: true }); } };
const writeFile = (root, rel, content) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content, 'utf8'); return p; };
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15000 });
const genKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

const HARDENED_OTEL = [
  'receivers:\n  otlp:\n    protocols:\n      grpc:\n        endpoint: 0.0.0.0:4317',
  'processors:\n  redaction:\n    blocked_values: [authorization, cookie]',
  'exporters:\n  otlp:\n    endpoint: https://localhost:4317\n    tls:\n      insecure: false\n    retention_days: 365',
  'service:\n  pipelines:\n    traces:\n      receivers: [otlp]\n      processors: [redaction]\n      exporters: [otlp]',
].join('\n');
const HARDENED_PROM = 'global:\n  retention: 365d\nremote_write:\n  - url: https://metrics.monitoring.svc.cluster.local/api/v1/write\n    tls_config:\n      insecure_skip_verify: false\n    authorization:\n      credentials_file: /run/secrets/prom-token\n';
const HARDENED_ALERT = 'receivers:\n  - name: sovereign-hook\n    webhook_configs:\n      - url: https://alerts.monitoring.svc.cluster.local/hook\n        http_config:\n          bearer_token_file: /run/secrets/am-token\n';
const HARDENED_GRAFANA = '[auth.anonymous]\nenabled = false\norg_role = Viewer\n';
const HARDENED_LOG = JSON.stringify({ endpoint: 'https://127.0.0.1:9443/ingest', fields: ['request_id', 'status'], redact: ['authorization', 'password', 'ssn'], retention_days: 180 });

describe('observability-audit-posture: control pairs for all 5 rules', () => {
  it('hardened sovereign stack passes with 0 findings across OTel, Prometheus, Alertmanager, Grafana & logging', () => {
    withTmp((dir) => {
      writeFile(dir, 'otel-collector.yaml', HARDENED_OTEL);
      writeFile(dir, 'prometheus.yml', HARDENED_PROM);
      writeFile(dir, 'alertmanager.yml', HARDENED_ALERT);
      writeFile(dir, 'grafana.ini', HARDENED_GRAFANA);
      writeFile(dir, 'audit-logging.json', HARDENED_LOG);
      const report = auditObservabilityPosture({ target: dir });
      assert.equal(report.status, 'PASSED');
      assert.deepEqual(report.findings, []);
      assert.deepEqual(report.summary, { filesAudited: 5, pipelinesAudited: 5, blocking: 0, advisory: 0 });
    });
  });

  it('vulnerable OTel, Prometheus, Alertmanager, Grafana & logging configs trigger all 5 rules + BLOCKED', () => {
    withTmp((dir) => {
      writeFile(dir, 'otel-collector.yaml', 'exporters:\n  otlp:\n    endpoint: http://ingest.external-telemetry.example:4318\n    tls:\n      insecure: true\n    include_headers: [authorization, cookie, x-api-key]\n    retention_days: 7\n');
      writeFile(dir, 'prometheus.yml', 'global:\n  retention: 14d\nremote_write:\n  - url: https://metrics.external-cloud.example/write\n    tls_config:\n      insecure_skip_verify: true\n');
      writeFile(dir, 'alertmanager.yml', 'receivers:\n  - name: ext\n    webhook_configs:\n      - url: http://hooks.external.example/alert\n');
      writeFile(dir, 'grafana.ini', '[auth.anonymous]\nenabled = true\norg_role = Admin\n');
      writeFile(dir, 'app-logging.json', JSON.stringify({ fields: ['password', 'ssn', 'credit_card'] }));
      const report = auditObservabilityPosture({ target: dir });
      assert.equal(report.status, 'BLOCKED');
      const rules = new Set(report.findings.map((f) => f.rule));
      for (const expected of ['tls-security:otel-insecure-exporter', 'security:telemetry-external-egress', 'security:telemetry-pii-unredacted', 'security:observability-auth-disabled', 'security:audit-log-retention-short']) {
        assert.ok(rules.has(expected), `expected rule ${expected} in ${[...rules].join(', ')}`);
      }
      assert.ok(report.summary.blocking >= 8);
      assert.equal(report.summary.advisory, 2);
      assert.ok(report.findings.every((f) => f.rule.startsWith('security:') || f.rule.startsWith('tls-security:')));
    });
  });

  it('allowHosts permits explicit sovereign partner host while preserving TLS and retention checks', () => {
    withTmp((dir) => {
      writeFile(dir, 'otel-collector.yaml', 'exporters:\n  otlp:\n    endpoint: https://otlp.partner.example:4317\n    retention: 30d\n');
      assert.equal(auditObservabilityPosture({ target: dir }).status, 'BLOCKED');
      const allowed = auditObservabilityPosture({ target: dir, allowHosts: ['otlp.partner.example'] });
      assert.equal(allowed.status, 'ADVISORY');
      assert.deepEqual(allowed.findings.map((f) => f.rule), ['security:audit-log-retention-short']);
    });
  });

  it('returns NOT CHECKED for empty directory, missing target, and symlinked config', () => {
    withTmp((dir) => {
      assert.equal(auditObservabilityPosture({ target: dir }).status, 'NOT CHECKED');
      assert.equal(auditObservabilityPosture({ target: path.join(dir, 'absent') }).status, 'NOT CHECKED');
      const real = writeFile(dir, 'other.txt', HARDENED_OTEL);
      fs.symlinkSync(real, path.join(dir, 'otel-link.yaml'));
      const sym = auditObservabilityPosture({ target: dir });
      assert.equal(sym.status, 'NOT CHECKED');
      assert.equal(sym.notChecked[0].code, 'SYMLINK_REJECTED');
    });
  });
});

describe('observability-audit-posture: CLI formats, strict exit codes & Ed25519 DSSE', () => {
  it('CLI supports json, md, sarif, --out, --strict, --help, and Ed25519 DSSE verify + tamper rejection', () => {
    withTmp((dir) => {
      assert.equal(runCli(['--help']).status, 0);
      assert.equal(runCli(['--target', dir]).status, 2);
      assert.equal(JSON.parse(runCli(['--target', dir]).stdout).status, 'NOT CHECKED');

      const advFile = writeFile(dir, 'otel-collector.yaml', 'exporters:\n  otlp:\n    endpoint: https://localhost:4317\n    retention: 14d\n');
      assert.equal(runCli(['--target', advFile]).status, 0);
      assert.equal(runCli(['--target', advFile, '--strict']).status, 1);

      fs.writeFileSync(advFile, HARDENED_OTEL, 'utf8');
      const { publicKey, privateKey } = genKeypair();
      const privPath = writeFile(dir, 'keys/priv.pem', privateKey);
      const outPath = path.join(dir, 'out/audit.dsse.json');

      const mdRun = runCli(['--target', dir, '--format', 'md']);
      assert.equal(mdRun.status, 0);
      assert.match(mdRun.stdout, /Status.*`PASSED`/);
      assert.equal(formatMarkdown(auditObservabilityPosture({ target: dir })).includes('PASSED'), true);

      const sarifRun = runCli(['--target', dir, '--format', 'sarif']);
      assert.equal(sarifRun.status, 0);
      assert.equal(JSON.parse(sarifRun.stdout).version, '2.1.0');
      assert.equal(formatSarif(auditObservabilityPosture({ target: dir })).runs[0].tool.driver.rules.length, 5);

      const signRun = runCli(['--target', dir, '--format', 'json', '--sign-key', privPath, '--out', outPath]);
      assert.equal(signRun.status, 0);
      const env = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      const verified = verifyDsse(env, publicKey);
      assert.equal(verified.ok, true);
      assert.equal(verified.verdict, 'PASSED');
      assert.equal(verified.statement.predicateType, OBSERVABILITY_PREDICATE_TYPE);

      assert.equal(verifyDsse(signDsse(auditObservabilityPosture({ target: dir }), privateKey), publicKey).ok, true);
      assert.equal(verifyDsse({ ...env, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).ok, false);
      assert.equal(verifyDsse(env, genKeypair().publicKey).ok, false);

      writeFile(dir, 'grafana.ini', '[auth.anonymous]\nenabled = true\norg_role = Editor\n');
      assert.equal(runCli(['--target', dir]).status, 1);
    });
  });
});
