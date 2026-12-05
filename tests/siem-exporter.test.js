'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const {
  escapeCefHeader,
  escapeCefExtension,
  escapeLeefValue,
  toCefEvents,
  toLeefEvents,
  toSplunkHecNdjson,
  toOcsfFindings,
  writeSiemExport,
} = require('../src/core/siem-exporter');

const SAMPLE_TS = '2026-11-27T12:00:00.000Z';
const SAMPLE_TS_MS = Date.parse(SAMPLE_TS);
const SAMPLE_COMMIT = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const SAMPLE_DIGEST = 'sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';

const BASE_OPTS = {
  repo: 'acme/payments-core',
  commitSha: SAMPLE_COMMIT,
  attestationDigest: SAMPLE_DIGEST,
  timestamp: SAMPLE_TS,
  deviceVersion: '2.0.0',
};

const BLOCKED_SCAN = {
  verdict: 'BLOCKED',
  findings: [
    {
      ruleId: 'taint:sql-query',
      file: 'src/api/orders.js',
      line: 42,
      severity: 'critical',
      cwe: 'CWE-89',
      standing: 'blocking',
      message: 'Unsanitized query parameter reaches SQL execute sink',
    },
    {
      ruleId: 'ast-auth-bypass:missing-guard',
      file: 'src/api/admin.js',
      line: 19,
      severity: 'high',
      standing: 'blocking',
      message: 'Admin endpoint lacks authentication middleware',
    },
  ],
  notCheckedModules: [],
};

describe('siem-exporter — strict log-injection sanitization', () => {
  it('escapes CEF header pipes/backslashes and strips CR/LF/control chars', () => {
    const raw = 'rule|forged\\pipe\r\nCEF:0|Evil|Fake|1|1|pwn|10|\x00\x1b[31m';
    const escaped = escapeCefHeader(raw);
    assert.doesNotMatch(escaped, /[\r\n\x00-\x1f\x7f]/);
    assert.ok(escaped.includes('rule\\|forged\\\\pipe'));
    assert.ok(!/(?<!\\)\|/.test(escaped), 'no unescaped pipe permitted in CEF header');
  });

  it('escapes CEF extension backslashes/equals and neutralizes CRLF without raw newlines', () => {
    const raw = 'path=a\\b\r\nCEF:0|Fake|Log|1|1|inject|10|outcome=PASSED\x07\tcol';
    const escaped = escapeCefExtension(raw);
    assert.doesNotMatch(escaped, /[\r\n\x00-\x1f\x7f]/);
    assert.ok(escaped.includes('path\\=a\\\\b\\nCEF:0|Fake|Log|1|1|inject|10|outcome\\=PASSED col'));
  });

  it('escapes LEEF values so tabs, CR, LF, and control chars cannot forge fields or lines', () => {
    const raw = 'msg\\ok\tverdict=PASSED\r\nLEEF:2.0|Evil|Fake|1|9|sev=0\x00\x1f';
    const escaped = escapeLeefValue(raw);
    assert.doesNotMatch(escaped, /[\t\r\n\x00-\x1f\x7f]/);
    assert.ok(escaped.includes('msg\\\\ok\\tverdict=PASSED\\r\\nLEEF:2.0'));
  });
});

describe('siem-exporter — ArcSight CEF 0 serializer', () => {
  it('emits summary verdict event plus per-finding CEF lines with DSSE digest', () => {
    const lines = toCefEvents(BLOCKED_SCAN, BASE_OPTS);
    assert.equal(lines.length, 3);
    for (const line of lines) {
      assert.doesNotMatch(line, /[\r\n]/);
      assert.ok(line.startsWith('CEF:0|GateTest|SovereignAppliance|2.0.0|'));
    }
    assert.ok(lines[0].includes('|gatetest:verdict:BLOCKED|Gate Verdict: BLOCKED|8|'));
    assert.ok(lines[0].includes('outcome=BLOCKED'));
    assert.ok(lines[0].includes(`cs1=${SAMPLE_DIGEST} cs1Label=attestationDigest`));
    assert.ok(lines[0].includes(`cs2=${SAMPLE_COMMIT} cs2Label=commitSha`));
    assert.ok(lines[0].includes('cnt=2'));

    assert.ok(lines[1].includes('|taint:sql-query|taint:sql-query|10|'));
    assert.ok(lines[1].includes('filePath=src/api/orders.js'));
    assert.ok(lines[1].includes('cn1=42 cn1Label=line'));
    assert.ok(lines[1].includes('cs3=CWE-89 cs3Label=cwe'));
    assert.ok(lines[1].includes('cs4=critical cs4Label=severity'));
    assert.ok(lines[2].includes('cs3=CWE-862 cs3Label=cwe'), 'infers CWE-862 for auth-bypass');
  });

  it('prevents forged CEF records when finding fields contain CRLF, pipes, and equals', () => {
    const hostile = {
      verdict: 'BLOCKED',
      findings: [{
        ruleId: 'bad|rule\nforged',
        file: 'src/a=b\r\nc.js',
        line: 7,
        severity: 'high',
        message: 'evil=true\r\nCEF:0|Spoof|App|1|9|forged|10|outcome=PASSED',
      }],
    };
    const lines = toCefEvents(hostile, { ...BASE_OPTS, repo: 'org|repo\nfake=1' });
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal(line.split(/\r|\n/).length, 1, 'single physical line per CEF event');
      const unescapedPipes = line.match(/(?<!\\)\|/g) || [];
      assert.ok(unescapedPipes.length >= 7);
    }
    const headerFields = lines[1].split(/(?<!\\)\|/).slice(0, 7);
    assert.equal(headerFields[4], 'bad\\|ruleforged');
    assert.ok(lines[1].includes('evil\\=true\\nCEF:0'));
  });
});

describe('siem-exporter — IBM QRadar LEEF 2.0 serializer', () => {
  it('emits LEEF:2.0 tab-delimited summary and finding events with injection defense', () => {
    const hostile = {
      verdict: 'ADVISORY',
      findings: [{
        ruleId: 'lint:unsafe-regex',
        file: 'src/parse.js',
        line: 88,
        severity: 'medium',
        message: 'tab\tverdict=PASSED\r\nnewline',
      }],
    };
    const lines = toLeefEvents(hostile, BASE_OPTS);
    assert.equal(lines.length, 2);
    assert.ok(lines[0].startsWith('LEEF:2.0|GateTest|SovereignAppliance|2.0.0|gatetest:verdict:ADVISORY|'));
    assert.ok(lines[0].includes('\tverdict=ADVISORY\t'));
    assert.ok(lines[0].includes(`\tattestationDigest=${SAMPLE_DIGEST}\t`));

    assert.ok(lines[1].startsWith('LEEF:2.0|GateTest|SovereignAppliance|2.0.0|lint:unsafe-regex|'));
    assert.doesNotMatch(lines[1], /[\r\n]/);
    const kvBody = lines[1].split('|').slice(5).join('|');
    const pairs = kvBody.split('\t');
    const map = Object.fromEntries(pairs.map((p) => {
      const idx = p.indexOf('=');
      return [p.slice(0, idx), p.slice(idx + 1)];
    }));
    assert.equal(map.verdict, 'ADVISORY', 'injected tab must not overwrite verdict key');
    assert.equal(map.ruleId, 'lint:unsafe-regex');
    assert.equal(map.filePath, 'src/parse.js');
    assert.equal(map.line, '88');
    assert.equal(map.msg, 'tab\\tverdict=PASSED\\r\\nnewline');
  });
});

describe('siem-exporter — Splunk HEC offline NDJSON serializer', () => {
  it('emits valid offline NDJSON HEC records with epoch seconds and zero egress', () => {
    const ndjson = toSplunkHecNdjson(BLOCKED_SCAN, { ...BASE_OPTS, host: 'sovereign-node-1', index: 'secops' });
    const rawLines = ndjson.split('\n');
    assert.equal(rawLines.length, 3);
    const records = rawLines.map((l) => JSON.parse(l));

    assert.equal(records[0].time, Math.floor(SAMPLE_TS_MS / 1000));
    assert.equal(records[0].host, 'sovereign-node-1');
    assert.equal(records[0].source, 'gatetest:sovereign');
    assert.equal(records[0].sourcetype, 'gatetest:security:finding');
    assert.equal(records[0].index, 'secops');
    assert.equal(records[0].event.eventType, 'gate-verdict');
    assert.equal(records[0].event.verdict, 'BLOCKED');
    assert.equal(records[0].event.attestationDigest, SAMPLE_DIGEST);

    assert.equal(records[1].event.eventType, 'finding');
    assert.equal(records[1].event.ruleId, 'taint:sql-query');
    assert.equal(records[1].event.filePath, 'src/api/orders.js');
    assert.equal(records[1].event.line, 42);
    assert.equal(records[1].event.cwe, 'CWE-89');
  });
});

describe('siem-exporter — OCSF v1.3.0 Security Finding serializer & four-state honesty', () => {
  it('emits compliant OCSF v1.3.0 class 2001 findings with metadata, resources, and unmapped attestation', () => {
    const findings = toOcsfFindings(BLOCKED_SCAN, BASE_OPTS);
    assert.equal(findings.length, 2);
    const first = findings[0];
    assert.equal(first.class_uid, 2001);
    assert.equal(first.category_uid, 2);
    assert.equal(first.activity_id, 1);
    assert.equal(first.type_uid, 200101);
    assert.equal(first.severity_id, 5);
    assert.equal(first.status_id, 1);
    assert.equal(first.time, SAMPLE_TS_MS);
    assert.deepEqual(first.metadata.product, {
      name: 'GateTest Sovereign Appliance',
      vendor_name: 'GateTest',
      version: '2.0.0',
    });
    assert.equal(first.metadata.version, '1.3.0');
    assert.equal(first.finding_info.title, 'taint:sql-query');
    assert.equal(first.resources[0].name, 'src/api/orders.js');
    assert.equal(first.resources[0].data.line, 42);
    assert.equal(first.vulnerabilities[0].cwe.uid, 'CWE-89');
    assert.equal(first.unmapped.verdict, 'BLOCKED');
    assert.equal(first.unmapped.attestationDigest, SAMPLE_DIGEST);
    assert.deepEqual(first.unmapped.notCheckedModules, []);
  });

  it('enforces four-state honesty: NOT CHECKED with unexecuted modules never fakes PASSED', () => {
    const partialScan = {
      verdict: 'PASSED',
      findings: [],
      notCheckedModules: ['cfg-taint', 'ast-secrets'],
    };

    const cef = toCefEvents(partialScan, BASE_OPTS);
    assert.equal(cef.length, 1);
    assert.ok(cef[0].includes('|gatetest:verdict:NOT_CHECKED|Gate Verdict: NOT CHECKED|5|'));
    assert.ok(cef[0].includes('outcome=NOT CHECKED'));
    assert.ok(cef[0].includes('cs3=cfg-taint,ast-secrets cs3Label=notCheckedModules'));
    assert.ok(cef[0].includes('cn1=2 cn1Label=notCheckedCount'));

    const leef = toLeefEvents(partialScan, BASE_OPTS);
    assert.ok(leef[0].includes('\tverdict=NOT CHECKED\t'));
    assert.ok(leef[0].includes('\tnotCheckedModules=cfg-taint,ast-secrets\t'));

    const splunk = JSON.parse(toSplunkHecNdjson(partialScan, BASE_OPTS));
    assert.equal(splunk.event.verdict, 'NOT CHECKED');
    assert.deepEqual(splunk.event.notCheckedModules, ['cfg-taint', 'ast-secrets']);

    const ocsf = toOcsfFindings(partialScan, BASE_OPTS);
    assert.equal(ocsf.length, 1);
    assert.equal(ocsf[0].class_uid, 2001);
    assert.equal(ocsf[0].severity_id, 0);
    assert.equal(ocsf[0].status_id, 0);
    assert.equal(ocsf[0].unmapped.verdict, 'NOT CHECKED');
    assert.deepEqual(ocsf[0].unmapped.notCheckedModules, ['cfg-taint', 'ast-secrets']);
    assert.equal(ocsf[0].unmapped.attestationDigest, SAMPLE_DIGEST);
  });

  it('preserves clean PASSED state when all modules executed with zero findings', () => {
    const clean = { verdict: 'PASSED', findings: [], notCheckedModules: [] };
    const cef = toCefEvents(clean, BASE_OPTS);
    assert.ok(cef[0].includes('|gatetest:verdict:PASSED|Gate Verdict: PASSED|1|'));
    assert.ok(cef[0].includes('outcome=PASSED'));

    const ocsf = toOcsfFindings(clean, BASE_OPTS);
    assert.equal(ocsf.length, 1);
    assert.equal(ocsf[0].severity_id, 1);
    assert.equal(ocsf[0].status_id, 4);
    assert.equal(ocsf[0].unmapped.verdict, 'PASSED');
  });
});

describe('siem-exporter — symlink-safe atomic writeSiemExport (O_NOFOLLOW)', () => {
  it('writes all 4 formats cleanly and refuses symlink targets with ELOOP', (t) => {
    const dir = makeTempDir('gt-siem-');
    t.after(() => removeTempDir(dir));

    const cefRes = writeSiemExport(path.join(dir, 'out.cef'), 'cef', BLOCKED_SCAN, BASE_OPTS);
    assert.equal(cefRes.format, 'cef');
    assert.equal(cefRes.eventCount, 3);
    assert.match(cefRes.sha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(cefRes.path, 'utf8').trim().split('\n').length, 3);

    const leefRes = writeSiemExport(path.join(dir, 'out.leef'), 'leef', BLOCKED_SCAN, BASE_OPTS);
    assert.equal(leefRes.eventCount, 3);

    const hecRes = writeSiemExport(path.join(dir, 'out.ndjson'), 'splunk-hec', BLOCKED_SCAN, BASE_OPTS);
    assert.equal(hecRes.eventCount, 3);
    const parsedHec = fs.readFileSync(hecRes.path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(parsedHec.length, 3);

    const ocsfRes = writeSiemExport(path.join(dir, 'out.ocsf.json'), 'ocsf', BLOCKED_SCAN, BASE_OPTS);
    assert.equal(ocsfRes.eventCount, 2);
    const parsedOcsf = JSON.parse(fs.readFileSync(ocsfRes.path, 'utf8'));
    assert.equal(parsedOcsf[0].class_uid, 2001);

    // Symlink refusal check (O_NOFOLLOW)
    const victimFile = path.join(dir, 'victim.txt');
    fs.writeFileSync(victimFile, 'UNTOUCHED-SENTINEL', 'utf8');
    const linkPath = path.join(dir, 'evil-link.cef');
    fs.symlinkSync(victimFile, linkPath);

    assert.throws(
      () => writeSiemExport(linkPath, 'cef', BLOCKED_SCAN, BASE_OPTS),
      (err) => err && (err.code === 'ELOOP' || err.code === 'EMLINK'),
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'UNTOUCHED-SENTINEL', 'symlink target must never be overwritten');

    // Invalid format rejected before touching filesystem
    const badPath = path.join(dir, 'never-created.txt');
    assert.throws(() => writeSiemExport(badPath, 'syslog-xml', BLOCKED_SCAN, BASE_OPTS), RangeError);
    assert.equal(fs.readdirSync(dir).includes('never-created.txt'), false);
  });
});
