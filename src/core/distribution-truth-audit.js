'use strict';

const fs = require('node:fs');
const path = require('path');

const OPEN_SOURCE_RE = /\b(?:free\s+and\s+open[- ]source|open[- ]source|foss)\b/gi;
const NEGATION_PREFIX_RE = /\b(?:not|never|no\s+longer|isn['’]t|aren['’]t|neither)\s+(?:a\s+|an\s+|free\s+and\s+)?$/i;
const THIRD_PARTY_OS_RE = /\b(?:third[- ]party|upstream|external|runtime|bundled|transitive)\b[^.\n]{0,36}\b(?:open[- ]source|foss)\b|\b(?:open[- ]source|foss)\s+(?:dependenc(?:y|ies)|librar(?:y|ies)|packages?|repositor(?:y|ies)|repos?|projects?|benchmarks?|vulnerabilit(?:y|ies)|components?\s+licensed\s+under\s+their\s+own\s+terms|software\s+we\s+build\s+on)\b|\bfair\s+use\b[^.\n]{0,40}\bopen[- ]source\s+licen[cs]e\b/i;

const MIT_RE = /\bMIT(?:[- ]licens(?:e|ed))?\b/g;
const MIT_LOWER_RE = /\bmit[- ]licens(?:e|ed)\b/gi;
const THIRD_PARTY_MIT_RE = /\b(?:third[- ]party|upstream|external|runtime|bundled|npm|transitive)\b[^.\n]{0,36}\bMIT\b|\bMIT(?:[- ]licens(?:e|ed))?\s+(?:dependenc(?:y|ies)|librar(?:y|ies)|packages?|components?)\b|\bdependenc(?:y|ies)\b[^.\n]{0,36}\bMIT\b/i;

const PERMISSIVE_DECL_RE = /(?:(?:^|["'\s])license\s*[:=]\s*["']?|badge\/license-|licensed\s+under\s+(?:the\s+)?)(?:apache[- ]?2(?:\.0)?|bsd[- ]?[23](?:-clause)?|isc|mpl[- ]?2(?:\.0)?|unlicense|cc0(?:[- ]?1\.0)?)\b/i;
const GPL_DECL_RE = /(?:(?:^|["'\s])license\s*[:=]\s*["']?|badge\/license-|licensed\s+under\s+(?:the\s+)?)(?:a?l?gpl(?:v?[23](?:\.0)?(?:-or-later|\+|(?:\s+or\s+later))?)?)\b/i;
const WP_CONNECTOR_CTX_RE = /\b(?:wordpress|wp[- ]plugin|wp)\b[^.\n]{0,40}\b(?:connector|plugin)\b|\bthin\s+(?:gpl\s+)?wordpress\s+connector\b/i;

const VENDOR_LEAK_RE = /\b(?:(?:powered\s+by|built\s+on|backed\s+by|runs?\s+on|uses?)\s+(?:anthropic|claude(?:\s+(?:sonnet|opus|haiku))?|openai|gpt-\d[\w.-]*|gemini)|claude\s+(?:sonnet|opus|haiku)|anthropic\s+claude|sonnet\s+[3-9]|opus\s+[3-9]|haiku\s+[3-9]|gpt-4o?)\b/i;

const RETIRED_BRAND_RES = [
  /\bcrontech(?:\.ai)?\b/i, // retired-ok: detector pattern for retired brand leak
  /\bhetzner\b/i, // retired-ok: detector pattern for retired brand leak
  /\b149\.28\.119\.158\b/,
  /gluecron\.vapron\.ai/i, // retired-ok: detector pattern for retired brand leak
  /github\.com\/ccantynz-alt\/(?:vapron|tallrig|crontech)/i, // retired-ok: detector pattern for retired brand leak
  /\bgatecode\.dev\b/i,
];

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SEE_LICENSE_RE = /^SEE LICENSE IN \S+$/;
const DEFAULT_CANONICAL_HOST = 'gatetest.io';
const DEFAULT_CANONICAL_REPO = 'github.com/crclabs-hq/gatetest';

const hasNegationBefore = (line, index) => NEGATION_PREFIX_RE.test(line.slice(Math.max(0, index - 36), index));
const makeViolation = (filePath, line, rule, message, snippet) => ({
  path: filePath, line, rule, message, snippet: String(snippet || '').trim().slice(0, 140),
});
const computeStatus = (checkedCount, unreadableCount, violations) => (
  violations.length > 0 ? 'BLOCKED' : (checkedCount === 0 || unreadableCount > 0 ? 'NOT CHECKED' : 'PASSED')
);

function checkOpenSourceAndMit(filePath, lineText, lineNum, violations) {
  for (const m of lineText.matchAll(OPEN_SOURCE_RE)) {
    if (hasNegationBefore(lineText, m.index) || THIRD_PARTY_OS_RE.test(lineText)) continue;
    violations.push(makeViolation(filePath, lineNum, 'false-open-source-claim', `False open-source/FOSS claim "${m[0]}" on proprietary GateTest distribution copy`, lineText));
    break;
  }
  const mitMatches = [...lineText.matchAll(MIT_RE), ...lineText.matchAll(MIT_LOWER_RE)];
  for (const m of mitMatches) {
    if (hasNegationBefore(lineText, m.index) || THIRD_PARTY_MIT_RE.test(lineText)) continue;
    violations.push(makeViolation(filePath, lineNum, 'false-mit-claim', `False MIT license claim "${m[0]}" on proprietary GateTest distribution copy`, lineText));
    break;
  }
}

function checkLineCopyTruth(filePath, lineText, lineNum, allowGplConnector) {
  const violations = [];
  checkOpenSourceAndMit(filePath, lineText, lineNum, violations);
  if (PERMISSIVE_DECL_RE.test(lineText) && !THIRD_PARTY_MIT_RE.test(lineText)) {
    violations.push(makeViolation(filePath, lineNum, 'conflicting-license-claim', 'Conflicting open-source license declaration on proprietary distribution copy', lineText));
  }
  if (GPL_DECL_RE.test(lineText) && !allowGplConnector && !WP_CONNECTOR_CTX_RE.test(lineText)) {
    violations.push(makeViolation(filePath, lineNum, 'conflicting-license-claim', 'GPL license declaration outside an explicit thin WordPress connector', lineText));
  }
  const vendorHit = VENDOR_LEAK_RE.exec(lineText);
  if (vendorHit) {
    violations.push(makeViolation(filePath, lineNum, 'vendor-brand-leak', `AI vendor/model name "${vendorHit[0]}" leaked in public distribution copy`, lineText));
  }
  for (const re of RETIRED_BRAND_RES) {
    const retiredHit = re.exec(lineText);
    if (retiredHit) {
      violations.push(makeViolation(filePath, lineNum, 'retired-brand-leak', `Retired internal brand/host "${retiredHit[0]}" leaked in distribution copy`, lineText));
      break;
    }
  }
  return violations;
}

function auditDistributionCopyTruth(documents) {
  if (!Array.isArray(documents) || documents.length === 0) return { status: 'NOT CHECKED', checkedCount: 0, violations: [] };
  let checkedCount = 0;
  let unreadableCount = 0;
  const violations = [];
  for (const doc of documents) {
    if (!doc || typeof doc.path !== 'string' || !doc.path.trim() || typeof doc.content !== 'string' || !doc.content.trim() || doc.unreadable === true) {
      unreadableCount += 1;
      continue;
    }
    checkedCount += 1;
    const allowGpl = Boolean(doc.allowGplConnector);
    const lines = doc.content.replace(/\r\n?/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i += 1) violations.push(...checkLineCopyTruth(doc.path, lines[i], i + 1, allowGpl));
  }
  return { status: computeStatus(checkedCount, unreadableCount, violations), checkedCount, violations };
}

function unquoteYaml(raw) {
  const s = raw.trim();
  const isQuoted = (s.startsWith('\'') && s.endsWith('\'')) || (s.startsWith('"') && s.endsWith('"'));
  return isQuoted ? s.slice(1, -1).replace(/''/g, '\'').replace(/\\"/g, '"') : s;
}

function parseActionYaml(content) {
  const result = {};
  let keys = 0;
  for (const rawLine of content.replace(/\r\n?/g, '\n').split('\n')) {
    if (!rawLine || /^\s*#/.test(rawLine) || /^\s/.test(rawLine)) continue;
    const m = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(rawLine);
    if (!m) continue;
    keys += 1;
    if (m[2].trim()) result[m[1]] = unquoteYaml(m[2]);
  }
  return keys > 0 ? result : null;
}

function normalizeRepoSlug(rawRepo) {
  const urlStr = typeof rawRepo === 'string' ? rawRepo.trim() : (rawRepo && typeof rawRepo.url === 'string' ? rawRepo.url.trim() : '');
  if (!urlStr) return { valid: false, slug: '', raw: '' };
  let parsed;
  try { parsed = new URL(urlStr.replace(/^git\+/, '')); } catch { return { valid: false, slug: '', raw: urlStr }; }
  if (parsed.protocol !== 'https:') return { valid: false, slug: '', raw: urlStr };
  const pathname = parsed.pathname.replace(/\.git$/i, '').replace(/\/+$/, '');
  return { valid: true, slug: `${parsed.hostname.toLowerCase()}${pathname.toLowerCase()}`, raw: urlStr };
}

function validateLicenseField(filePath, license, isServerJson, allowGplConnector) {
  if (typeof license !== 'string' || !license.trim()) {
    return makeViolation(filePath, 1, 'missing-license', 'Distribution manifest is missing a truthful proprietary license field', '');
  }
  const value = license.trim();
  if (value === 'UNLICENSED' || SEE_LICENSE_RE.test(value)) return null;
  if (isServerJson && /^proprietary$/i.test(value)) return null;
  if (allowGplConnector && value === 'GPL-2.0-or-later') return null;
  return makeViolation(filePath, 1, 'invalid-proprietary-license', `Manifest license "${value}" must be UNLICENSED or SEE LICENSE IN ... (GPL-2.0-or-later allowed only on thin WP connectors)`, value);
}

function validateHomepageAndRepo(filePath, parsed, opts, seen) {
  const violations = [];
  if (Object.prototype.hasOwnProperty.call(parsed, 'homepage')) {
    const rawHp = typeof parsed.homepage === 'string' ? parsed.homepage.trim() : '';
    let hpUrl = null;
    try { hpUrl = rawHp ? new URL(rawHp) : null; } catch { hpUrl = null; }
    const host = hpUrl ? hpUrl.hostname.toLowerCase().replace(/^www\./, '') : '';
    if (!hpUrl || hpUrl.protocol !== 'https:' || host !== opts.canonicalHost) {
      violations.push(makeViolation(filePath, 1, 'inconsistent-homepage', `Manifest homepage "${rawHp}" must use https://${opts.canonicalHost}`, rawHp));
    } else if (seen.homepageOrigin && seen.homepageOrigin !== hpUrl.origin.toLowerCase()) {
      violations.push(makeViolation(filePath, 1, 'inconsistent-homepage', `Manifest homepage origin "${hpUrl.origin}" conflicts with "${seen.homepageOrigin}"`, rawHp));
    } else if (!seen.homepageOrigin) {
      seen.homepageOrigin = hpUrl.origin.toLowerCase();
    }
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'repository')) {
    const repo = normalizeRepoSlug(parsed.repository);
    const matchesCanonical = repo.valid && (repo.slug === opts.canonicalRepo || repo.slug.startsWith(`${opts.canonicalRepo}-`));
    if (!matchesCanonical) {
      violations.push(makeViolation(filePath, 1, 'inconsistent-repository', `Manifest repository "${repo.raw}" does not match canonical https://${opts.canonicalRepo}`, repo.raw));
    } else if (seen.repoSlug && seen.repoSlug !== repo.slug) {
      violations.push(makeViolation(filePath, 1, 'inconsistent-repository', `Manifest repository "${repo.slug}" conflicts with "${seen.repoSlug}"`, repo.raw));
    } else if (!seen.repoSlug) {
      seen.repoSlug = repo.slug;
    }
  }
  return violations;
}

function validateActionManifest(filePath, parsed, opts, seen, allowGplConnector) {
  const violations = [];
  if (typeof parsed.name !== 'string' || !parsed.name.trim()) {
    violations.push(makeViolation(filePath, 1, 'invalid-action-manifest', 'Action manifest is missing a non-empty name', ''));
  }
  if (typeof parsed.description !== 'string' || !parsed.description.trim()) {
    violations.push(makeViolation(filePath, 1, 'invalid-action-manifest', 'Action manifest is missing a non-empty description', ''));
  } else {
    violations.push(...checkLineCopyTruth(filePath, parsed.description, 1, allowGplConnector));
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'license')) {
    const licHit = validateLicenseField(filePath, parsed.license, false, allowGplConnector);
    if (licHit) violations.push(licHit);
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'version') && !SEMVER_RE.test(String(parsed.version || '').trim())) {
    violations.push(makeViolation(filePath, 1, 'invalid-version', `Manifest version "${parsed.version}" is not valid non-empty semver`, String(parsed.version || '')));
  }
  if (typeof parsed.author === 'string') {
    violations.push(...checkLineCopyTruth(filePath, parsed.author, 1, allowGplConnector));
  }
  violations.push(...validateHomepageAndRepo(filePath, parsed, opts, seen));
  return violations;
}

function auditSingleManifest(entry, opts, seen) {
  if (!entry || typeof entry.path !== 'string' || !entry.path.trim() || entry.unreadable === true) return { readable: false, violations: [] };
  const isYaml = /\.ya?ml$/i.test(entry.path);
  let parsed = null;
  if (entry.data && typeof entry.data === 'object' && !Array.isArray(entry.data)) {
    parsed = entry.data;
  } else if (typeof entry.content === 'string' && entry.content.trim()) {
    if (isYaml) parsed = parseActionYaml(entry.content);
    else { try { parsed = JSON.parse(entry.content); } catch { parsed = null; } }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { readable: false, violations: [] };
  const allowGpl = Boolean(entry.allowGplConnector);
  if (isYaml) return { readable: true, violations: validateActionManifest(entry.path, parsed, opts, seen, allowGpl) };
  const violations = [];
  const isServerJson = path.basename(entry.path).toLowerCase() === 'server.json';
  const licHit = validateLicenseField(entry.path, parsed.license, isServerJson, allowGpl);
  if (licHit) violations.push(licHit);
  const ver = typeof parsed.version === 'string' ? parsed.version.trim() : '';
  if (!ver || !SEMVER_RE.test(ver)) {
    violations.push(makeViolation(entry.path, 1, ver ? 'invalid-version' : 'missing-version', `Manifest version "${ver}" must be a valid non-empty semver string`, ver));
  }
  for (const field of ['description', 'displayName']) {
    if (typeof parsed[field] === 'string' && parsed[field].trim()) {
      violations.push(...checkLineCopyTruth(entry.path, parsed[field], 1, allowGpl));
    }
  }
  violations.push(...validateHomepageAndRepo(entry.path, parsed, opts, seen));
  return { readable: true, violations };
}

function auditDistributionManifests(manifests, options) {
  if (!Array.isArray(manifests) || manifests.length === 0) return { status: 'NOT CHECKED', checkedCount: 0, violations: [] };
  const opts = {
    canonicalHost: (options && options.canonicalHost) || DEFAULT_CANONICAL_HOST,
    canonicalRepo: (options && options.canonicalRepo) || DEFAULT_CANONICAL_REPO,
  };
  let checkedCount = 0;
  let unreadableCount = 0;
  const violations = [];
  const seen = { homepageOrigin: null, repoSlug: null };
  for (const entry of manifests) {
    const res = auditSingleManifest(entry, opts, seen);
    if (!res.readable) { unreadableCount += 1; continue; }
    checkedCount += 1;
    violations.push(...res.violations);
  }
  return { status: computeStatus(checkedCount, unreadableCount, violations), checkedCount, violations };
}

const LEGAL_FILE_RE = /\.(?:tsx?|jsx?|mjs|cjs)$/i;

function walkLegalFiles(dir, root, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    // error-ok: an unreadable (EACCES) or vanished directory fails closed as NOT CHECKED, never a silent PASS
    out.push({ path: `${path.relative(root, dir).split(path.sep).join('/')}/`, content: null, unreadable: true });
    return;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.next') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkLegalFiles(full, root, out);
    else if (LEGAL_FILE_RE.test(entry.name)) {
      const rel = path.relative(root, full).split(path.sep).join('/');
      try {
        out.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
      } catch {
        out.push({ path: rel, content: null, unreadable: true }); // error-ok: unreadable legal file surfaces as NOT CHECKED
      }
    }
  }
}

function auditLegalDirectory(repoRoot, options) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) {
    return { status: 'NOT CHECKED', checkedCount: 0, violations: [] };
  }
  const root = path.resolve(repoRoot);
  const legalRelDir = (options && options.legalRelDir) || path.join('website', 'app', 'legal');
  const legalDir = path.join(root, legalRelDir);
  if (!fs.existsSync(legalDir) || !fs.statSync(legalDir).isDirectory()) {
    return { status: 'NOT CHECKED', checkedCount: 0, violations: [] };
  }
  const docs = [];
  walkLegalFiles(legalDir, root, docs);
  if (!options || options.includeSupportFacts !== false) {
    const factsPath = path.join(root, 'website', 'app', 'data', 'support-facts.json');
    if (fs.existsSync(factsPath)) {
      try {
        docs.push({ path: 'website/app/data/support-facts.json', content: fs.readFileSync(factsPath, 'utf8') });
      } catch {
        docs.push({ path: 'website/app/data/support-facts.json', content: null, unreadable: true }); // error-ok: unreadable facts file surfaces as NOT CHECKED
      }
    }
  }
  return auditDistributionCopyTruth(docs);
}

module.exports = { auditDistributionCopyTruth, auditDistributionManifests, auditLegalDirectory };
