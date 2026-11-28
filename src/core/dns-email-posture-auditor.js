'use strict';

/**
 * Sovereign Offline DNS Zone, SPF/DKIM/DMARC, CAA & Subdomain-Takeover Posture Auditor.
 * Deterministic zero-network auditor for BIND zones and DNS JSON snapshots with
 * four-state honesty, Markdown/SARIF 2.1.0 renderers, and Ed25519 DSSE v1 attestation.
 */

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const DNS_POSTURE_PREDICATE_TYPE = 'https://gatetest.io/schemas/dns-email-posture/v1';
const MAX_ZONE_BYTES = 2 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BIND_FILE_RE = /\.(?:zone|db)$/i, BIND_PREFIX_RE = /^db\./i, DNS_JSON_RE = /(?:dns|zone).*\.json$/i;
const RR_TYPES = new Set(['SOA', 'NS', 'A', 'AAAA', 'CNAME', 'MX', 'TXT', 'CAA', 'SRV', 'PTR', 'DS', 'DNSKEY', 'TLSA', 'HTTPS', 'SVCB', 'SPF', 'NAPTR']);
const TAKEOVER_SUFFIX_RE = /(?:\.s3-website(?:[.-][a-z0-9.-]+)?|\.herokudns\.com|\.azurewebsites\.net|\.github\.io|\.ghost\.io|\.pantheonsite\.io)$/i;
const PRIVATE_ZONE_RE = /\.(?:local|internal|lan|private|home\.arpa)$/i;
const SPF_LOOKUP_RE = /^(?:include:|a(?:[:/]|$)|mx(?:[:/]|$)|ptr(?:[:]|$)|exists:|redirect=)/i;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

const defRule = (rule, name, defaultSeverity, title, remediation) => Object.freeze({ rule, name, defaultSeverity, title, remediation });
const RULES = Object.freeze({
  'security:dns-dmarc-weak-or-missing': defRule('security:dns-dmarc-weak-or-missing', 'DnsDmarcWeakOrMissing', 'BLOCKED', 'DMARC policy is missing, non-enforcing (p=none), or incomplete', 'Publish _dmarc TXT with v=DMARC1; p=reject; pct=100; rua=mailto:<addr>.'),
  'security:dns-spf-permissive-or-overflow': defRule('security:dns-spf-permissive-or-overflow', 'DnsSpfPermissiveOrOverflow', 'BLOCKED', 'SPF record allows permissive +all/?all or exceeds 10 DNS lookups', 'Restrict SPF to -all and keep DNS-lookup mechanisms at or below 10.'),
  'tls-security:dns-caa-missing': defRule('tls-security:dns-caa-missing', 'DnsCaaMissing', 'ADVISORY', 'Zone publishes web host records without CAA issuance restrictions', 'Add CAA 0 issue "<ca-domain>" records to restrict TLS certificate issuance.'),
  'security:dns-dangling-cname-target': defRule('security:dns-dangling-cname-target', 'DnsDanglingCnameTarget', 'BLOCKED', 'CNAME points to a third-party hosting suffix prone to subdomain takeover', 'Remove stale CNAME records or verify active ownership on the hosting target.'),
  'security:dns-private-ip-leak': defRule('security:dns-private-ip-leak', 'DnsPrivateIpLeak', 'ADVISORY', 'Public DNS zone exposes an RFC1918 private IPv4 address in an A record', 'Move internal hostnames to private split-horizon DNS zones.'),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const stripDot = (s) => String(s || '').trim().replace(/\.+$/, '');
const makeFinding = (rule, severity, file, line, zone, record, message) => ({ rule, severity, file, line: Math.max(1, Number(line) || 1), zone, record, message, remediation: RULES[rule].remediation });
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};

function readTextSafe(filePath, rootReal) {
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'READ_ERROR', reason: sym ? 'Symlink rejected (O_NOFOLLOW)' : (err && err.message) || 'Unreadable file' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', reason: 'Target path is not a regular file' };
    if (st.size > MAX_ZONE_BYTES) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${MAX_ZONE_BYTES} byte limit` };
    if (rootReal) {
      const real = fs.realpathSync(filePath);
      if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes target root' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' }; }
  finally { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ } }
}

const isBindFileName = (n) => BIND_FILE_RE.test(n) || BIND_PREFIX_RE.test(n);
const isDnsJsonName = (n) => DNS_JSON_RE.test(n);

function discoverDnsTargets(targetPath) {
  const abs = path.resolve(targetPath);
  let lst;
  try { lst = fs.lstatSync(abs); } catch (err) { return { ok: false, rootReal: null, targets: [], notChecked: [{ path: targetPath, code: (err && err.code) || 'MISSING_TARGET', reason: 'Target path does not exist or is unreadable' }] }; }
  if (lst.isSymbolicLink()) return { ok: false, rootReal: null, targets: [], notChecked: [{ path: targetPath, code: 'SYMLINK_REJECTED', reason: 'Symlink target rejected' }] };
  if (lst.isFile()) {
    const real = fs.realpathSync(abs);
    return { ok: true, rootReal: path.dirname(real), targets: [{ absPath: real, relPath: path.basename(abs), kind: path.extname(real).toLowerCase() === '.json' ? 'json' : 'bind', explicit: true }], notChecked: [] };
  }
  if (!lst.isDirectory()) return { ok: false, rootReal: null, targets: [], notChecked: [{ path: targetPath, code: 'UNSUPPORTED_TARGET', reason: 'Target must be a file or directory' }] };

  const rootReal = fs.realpathSync(abs), targets = [], notChecked = [];
  const walk = (dir, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (err) { notChecked.push({ path: ancestors.join('/') || '.', code: (err && err.code) || 'READDIR_ERROR', reason: 'Directory unreadable' }); return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name), rel = ancestors.length ? `${ancestors.join('/')}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { if (isBindFileName(entry.name) || isDnsJsonName(entry.name)) notChecked.push({ path: rel, code: 'SYMLINK_REJECTED', reason: 'Symlinked DNS file rejected' }); continue; }
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name)) walk(full, [...ancestors, entry.name]); }
      else if (entry.isFile() && isBindFileName(entry.name)) targets.push({ absPath: full, relPath: rel, kind: 'bind', explicit: false });
      else if (entry.isFile() && isDnsJsonName(entry.name)) targets.push({ absPath: full, relPath: rel, kind: 'json', explicit: false });
    }
  };
  walk(rootReal, []);
  targets.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { ok: true, rootReal, targets, notChecked };
}

const unquoteTxtRdata = (rdata) => { const parts = rdata.match(/"(?:\\.|[^"\\])*"/g); return parts ? parts.map((p) => p.slice(1, -1).replace(/\\(["\\])/g, '$1')).join('') : rdata.trim(); };
const normalizeOwner = (raw, origin) => { const c = String(raw || '').trim(); if (!c || c === '@') return origin || '@'; return c.endsWith('.') ? stripDot(c).toLowerCase() : (origin ? `${c.toLowerCase()}.${origin}` : c.toLowerCase()); };

function parseBindZone(content, relPath) {
  const fallbackZone = stripDot(path.basename(relPath || 'zone').replace(BIND_FILE_RE, '').replace(BIND_PREFIX_RE, '')).toLowerCase() || 'zone';
  const rawLines = String(content || '').split(/\r?\n/), logical = [];
  let buf = '', startLine = 1, depth = 0, inherited = false;
  for (let i = 0; i < rawLines.length; i += 1) {
    const stripped = rawLines[i].replace(/"(?:\\.|[^"\\])*"|;.*$/g, (m) => (m[0] === ';' ? '' : m));
    if (depth === 0) { if (!stripped.trim()) continue; startLine = i + 1; inherited = /^\s/.test(stripped); buf = stripped.trim(); }
    else buf += ` ${stripped.trim()}`;
    const noQ = stripped.replace(/"(?:\\.|[^"\\])*"/g, '');
    depth += (noQ.match(/\(/g) || []).length - (noQ.match(/\)/g) || []).length;
    if (depth <= 0) {
      depth = 0;
      const flat = buf.replace(/"(?:\\.|[^"\\])*"|[()]/g, (m) => (m[0] === '"' ? m : ' ')).replace(/\s+/g, ' ').trim();
      if (flat) logical.push({ line: startLine, inherited, text: flat });
      buf = '';
    }
  }
  if (buf.trim()) logical.push({ line: startLine, inherited, text: buf.trim() });

  let origin = '', lastOwner = '@';
  const records = [];
  for (const item of logical) {
    if (item.text.startsWith('$')) { const m = /^\$ORIGIN\s+(\S+)/i.exec(item.text); if (m) origin = stripDot(m[1]).toLowerCase(); continue; }
    const toks = [], tokRe = /"(?:\\.|[^"\\])*"|\S+/g;
    let tm;
    while ((tm = tokRe.exec(item.text)) !== null) toks.push({ val: tm[0], idx: tm.index });
    if (!toks.length) continue;
    let pos = 0, owner = lastOwner;
    if (!item.inherited) { owner = toks[0].val; lastOwner = owner; pos = 1; }
    for (let k = 0; k < 2 && pos < toks.length; k += 1) {
      const up = toks[pos].val.toUpperCase();
      if (/^\d+[SMHDW]?$/.test(up) || up === 'IN' || up === 'CH' || up === 'HS') pos += 1; else break;
    }
    if (pos + 1 >= toks.length) continue;
    const type = toks[pos].val.toUpperCase();
    if (!RR_TYPES.has(type)) continue;
    const rawRdata = item.text.slice(toks[pos + 1].idx).trim();
    records.push({ name: normalizeOwner(owner, origin || fallbackZone), type, value: (type === 'TXT' || type === 'SPF') ? unquoteTxtRdata(rawRdata) : rawRdata, line: item.line });
  }
  return { zone: origin || fallbackZone, records };
}

function parseDnsJson(content, relPath) {
  let parsed;
  try { parsed = JSON.parse(content); } catch (err) { return { ok: false, skip: false, code: 'INVALID_JSON', reason: `Invalid JSON: ${err.message}` }; }
  const fallbackZone = stripDot(path.basename(relPath || 'zone', '.json')).toLowerCase();
  const rawZones = Array.isArray(parsed && parsed.zones) ? parsed.zones : (parsed && Array.isArray(parsed.records) ? [parsed] : null);
  if (!rawZones) return { ok: false, skip: true };
  const zones = [];
  for (const z of rawZones) {
    if (!z || !Array.isArray(z.records)) continue;
    const zone = stripDot(z.zone || z.origin || z.domain || fallbackZone).toLowerCase() || fallbackZone, records = [];
    for (let i = 0; i < z.records.length; i += 1) {
      const r = z.records[i];
      if (!r || typeof r !== 'object' || typeof r.name !== 'string' || typeof r.type !== 'string' || r.value === undefined || r.value === null) continue;
      records.push({ name: normalizeOwner(r.name, zone), type: r.type.trim().toUpperCase(), value: String(r.value).trim(), line: Number(r.line) || (i + 1) });
    }
    if (records.length) zones.push({ zone, records });
  }
  return zones.length ? { ok: true, zones } : { ok: false, skip: true };
}

const isPrivateIpv4 = (ip) => {
  const m = IPV4_RE.exec(String(ip || '').trim());
  if (!m) return false;
  const o = m.slice(1).map(Number);
  return !o.some((n) => n < 0 || n > 255) && (o[0] === 10 || (o[0] === 192 && o[1] === 168) || (o[0] === 172 && o[1] >= 16 && o[1] <= 31));
};

function auditZone(zoneName, records, relPath) {
  const findings = [], hasCaa = records.some((r) => r.type === 'CAA');
  const firstWeb = records.find((r) => r.type === 'A' || r.type === 'AAAA' || r.type === 'CNAME');
  const isMailZone = records.some((r) => r.type === 'MX' || (r.type === 'TXT' && (/^v=spf1(?:\s|$)/i.test(r.value) || r.name.includes('_domainkey'))));
  const dmarcRecs = records.filter((r) => r.type === 'TXT' && (/^v=dmarc1(?:\s*;|\s|$)/i.test(r.value) || r.name === '_dmarc' || r.name.startsWith('_dmarc.')));

  if (isMailZone && !dmarcRecs.length) findings.push(makeFinding('security:dns-dmarc-weak-or-missing', 'BLOCKED', relPath, 1, zoneName, '_dmarc', `Zone "${zoneName}" defines mail records without a DMARC TXT policy`));
  for (const r of dmarcRecs) {
    const tags = Object.create(null);
    for (const seg of r.value.split(';')) { const eq = seg.indexOf('='); if (eq > 0) tags[seg.slice(0, eq).trim().toLowerCase()] = seg.slice(eq + 1).trim(); }
    const policy = (tags.p || '').toLowerCase();
    if (!policy || policy === 'none' || (policy !== 'quarantine' && policy !== 'reject')) {
      findings.push(makeFinding('security:dns-dmarc-weak-or-missing', 'BLOCKED', relPath, r.line, zoneName, r.name, `DMARC record uses non-enforcing policy "${policy || 'missing'}"`));
    } else {
      const pct = tags.pct !== undefined ? Number(tags.pct) : 100;
      if (Number.isNaN(pct) || pct < 100) findings.push(makeFinding('security:dns-dmarc-weak-or-missing', 'ADVISORY', relPath, r.line, zoneName, r.name, `DMARC policy applies to pct=${tags.pct} (<100%)`));
      if (!tags.rua) findings.push(makeFinding('security:dns-dmarc-weak-or-missing', 'ADVISORY', relPath, r.line, zoneName, r.name, 'DMARC record omits rua= aggregate reporting destination'));
    }
  }
  for (const r of records) {
    if (r.type === 'TXT' && /^v=spf1(?:\s|$)/i.test(r.value)) {
      const mechs = r.value.trim().split(/\s+/).slice(1), badAll = mechs.find((t) => /^[+?]?all$/i.test(t));
      if (badAll) findings.push(makeFinding('security:dns-spf-permissive-or-overflow', 'BLOCKED', relPath, r.line, zoneName, r.name, `SPF record uses permissive terminator "${badAll}"`));
      const lookups = mechs.filter((t) => SPF_LOOKUP_RE.test(t.replace(/^[+\-~?]/, ''))).length;
      if (lookups > 10) findings.push(makeFinding('security:dns-spf-permissive-or-overflow', 'BLOCKED', relPath, r.line, zoneName, r.name, `SPF record requires ${lookups} DNS lookups (exceeds RFC 7208 limit of 10)`));
    }
    if (r.type === 'CNAME') {
      const target = stripDot(r.value).toLowerCase();
      if (TAKEOVER_SUFFIX_RE.test(target)) findings.push(makeFinding('security:dns-dangling-cname-target', 'BLOCKED', relPath, r.line, zoneName, r.name, `CNAME "${r.name}" targets takeover-prone suffix "${target}"`));
    }
    if (r.type === 'A' && !PRIVATE_ZONE_RE.test(zoneName) && isPrivateIpv4(r.value)) findings.push(makeFinding('security:dns-private-ip-leak', 'ADVISORY', relPath, r.line, zoneName, r.name, `Public zone A record "${r.name}" exposes private RFC1918 IP ${r.value}`));
  }
  if (firstWeb && !hasCaa) findings.push(makeFinding('tls-security:dns-caa-missing', 'ADVISORY', relPath, firstWeb.line, zoneName, firstWeb.name, `Zone "${zoneName}" defines web host records without any CAA record`));
  return findings;
}

function auditDnsPosture(targetInput, opts = {}) {
  const targetPath = typeof targetInput === 'string' ? targetInput : (targetInput && targetInput.target);
  const options = typeof targetInput === 'object' && targetInput !== null ? targetInput : opts;
  if (!targetPath) throw new TypeError('target path is required');
  const disc = discoverDnsTargets(targetPath), files = [], findings = [], notChecked = [...disc.notChecked];
  let zonesAudited = 0, recordsAudited = 0;

  for (const item of disc.targets) {
    const read = readTextSafe(item.absPath, disc.rootReal);
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    if (item.kind === 'json') {
      const parsed = parseDnsJson(read.content, item.relPath);
      if (!parsed.ok) { if (!parsed.skip || item.explicit) notChecked.push({ path: item.relPath, code: parsed.code || 'NOT_DNS_JSON', reason: parsed.reason || 'JSON snapshot missing records array' }); continue; }
      files.push({ path: item.relPath, format: 'json', sha256: read.sha256, bytes: read.bytes });
      for (const z of parsed.zones) { zonesAudited += 1; recordsAudited += z.records.length; findings.push(...auditZone(z.zone, z.records, item.relPath)); }
    } else {
      const parsed = parseBindZone(read.content, item.relPath);
      if (!parsed.records.length) { if (item.explicit) notChecked.push({ path: item.relPath, code: 'NO_RECORDS', reason: 'No parseable DNS records found in zone file' }); continue; }
      files.push({ path: item.relPath, format: 'bind', sha256: read.sha256, bytes: read.bytes });
      zonesAudited += 1; recordsAudited += parsed.records.length; findings.push(...auditZone(parsed.zone, parsed.records, item.relPath));
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule) || a.record.localeCompare(b.record));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length, advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const status = (!files.length || !zonesAudited || (notChecked.length > 0 && blocking === 0)) ? 'NOT CHECKED' : (blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  return { schemaVersion: '1.0.0', predicateType: DNS_POSTURE_PREDICATE_TYPE, generatedAt: options.generatedAt || new Date().toISOString(), target: path.basename(path.resolve(targetPath)), status, summary: { filesAudited: files.length, zonesAudited, recordsAudited, blocking, advisory }, files, findings, notChecked };
}

function formatMarkdown(report) {
  const s = report.summary || {}, lines = ['# GateTest Offline DNS & Email Posture Report', '', `- **Status:** \`${report.status}\``, `- **Files Audited:** ${s.filesAudited || 0} | **Zones:** ${s.zonesAudited || 0} | **Records:** ${s.recordsAudited || 0}`, `- **Findings:** ${s.blocking || 0} blocking, ${s.advisory || 0} advisory`, ''];
  if ((report.findings || []).length) lines.push('## Findings', '', '| Severity | Rule | Zone | Location | Message |', '| --- | --- | --- | --- | --- |', ...report.findings.map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.zone}\` | \`${f.file}:${f.line}\` | ${f.message} |`), '');
  return lines.join('\n');
}

const formatSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest DNS & Email Posture Auditor', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.rule, name: r.name, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.defaultSeverity === 'BLOCKED' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }] })),
  }],
});

function signDsse(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const subject = (report.files || []).length ? report.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } })) : [{ name: report.target || 'dns-posture', digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject, predicateType: DNS_POSTURE_PREDICATE_TYPE, predicate: report }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ ok: false, status, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('Invalid DSSE envelope');
  if (!publicKeyPem) return fail('No public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('Malformed base64 DSSE payload');
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Missing DSSE signatures');
  let pubKey;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); }
  catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((s) => { const b = s && decodeStrictBase64(s.sig); if (!b || b.length !== 64) return false; try { return crypto.verify(null, pae, pubKey, b); } catch { return false; /* error-ok: signature rejected */ } });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== DNS_POSTURE_PREDICATE_TYPE) return fail('Statement type or predicateType mismatch');
  const report = statement.predicate;
  if (!report || typeof report.status !== 'string') return fail('Statement missing posture status');
  return { ok: true, status: 'verified', verdict: report.status, keyId: matched.keyid || keyIdForPublicKey(pubKey), statement, report };
}

module.exports = { DNS_POSTURE_PREDICATE_TYPE, RULES, readTextSafe, parseBindZone, parseDnsJson, auditDnsPosture, formatMarkdown, formatSarif, signDsse, verifyDsse };
