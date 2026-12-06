'use strict';
/**
 * Honest confidence-calibrator store loader (GT-F.9).
 *
 * Reads trainer calibration JSON stores (canonical schema, legacy aliases, and
 * `confidence-calibrator-latest.json` outputs) with strict three-state honesty:
 * PASSED / BLOCKED / NOT CHECKED. Missing, corrupt, stale, under-sampled, or
 * out-of-range stores never fake a pass or fall back to guessed weights.
 */

const fs = require('fs');

const DEFAULT_MAX_AGE_DAYS = 14;
const DEFAULT_MIN_SAMPLES = 20;
const MAX_STORE_BYTES = 5 * 1024 * 1024;
const MS_PER_DAY = 86400000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const KNOWN_FIXTURE_RULE_KEYS = new Set([
  'totally-novel-rule', 'novel-rule-x', 'no-such-rule', 'test-rule-key',
  'rule-A', 'rule-B', 'rule-C', 'rule-a', 'rule-b', 'rule-c',
  'rare-rule', 'old-rule',
]);

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isUnitNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const isNonNegInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const round4 = (v) => Number(v.toFixed(4));

function computeCalibratedWeight(raw) {
  if (!isPlainObject(raw)) return undefined;
  if (isUnitNumber(raw.weight)) return round4(raw.weight);
  const hasFp = isUnitNumber(raw.fpRatio);
  const hasSup = isUnitNumber(raw.suppressibleRatio);
  if (hasFp && hasSup) return round4(1 - Math.max(raw.fpRatio, raw.suppressibleRatio));
  if (hasFp) return round4(1 - raw.fpRatio);
  if (hasSup) return round4(1 - raw.suppressibleRatio);
  return undefined;
}

function sanitizeErrorMessage(err) {
  const raw = String((err && err.message) || err || 'unknown error');
  const firstLine = raw.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || 'unknown error';
  return firstLine
    .replace(/(\bpostgres(?:ql)?:\/\/)[^\s@]+@/gi, '$1***@')
    .replace(/:\/\/[^@\s/]+@/g, '://***@')
    .replace(/(\bpassword=)[^\s&;]+/gi, '$1***');
}

function notChecked(reason, extra = {}) {
  return { status: 'NOT CHECKED', loaded: false, stale: false, reason, calibration: null, ...extra };
}

function parseTimestampMs(raw) {
  const val = raw.trainedAt ?? raw.generatedAt ?? raw.calibratedAt ?? raw.updatedAt;
  if (typeof val === 'number') return Number.isFinite(val) && val > 0 && Number.isFinite(new Date(val).getTime()) ? val : null;
  if (typeof val !== 'string' || !val.trim()) return null;
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? ms : null;
}

function validateBuckets(rawBuckets) {
  if (!Array.isArray(rawBuckets) || rawBuckets.length === 0) {
    return { error: 'calibration buckets must be a non-empty array' };
  }
  const out = [];
  for (let i = 0; i < rawBuckets.length; i += 1) {
    const b = rawBuckets[i];
    if (!isPlainObject(b)) return { error: `calibration bucket[${i}] must be an object` };
    const calibrated = b.calibrated ?? b.value ?? b.score;
    if (!isUnitNumber(b.min) || !isUnitNumber(b.max) || !isUnitNumber(calibrated) || b.min > b.max) {
      return { error: `calibration bucket[${i}] must have finite [0, 1] bounds with min <= max` };
    }
    out.push({ min: b.min, max: b.max, calibrated });
  }
  out.sort((a, b) => a.min - b.min || a.max - b.max);
  return { buckets: out };
}

function normalizeRuleEntry(raw, ruleId) {
  const trimmedRuleId = typeof ruleId === 'string' ? ruleId.trim() : '';
  if (!trimmedRuleId || FORBIDDEN_KEYS.has(trimmedRuleId)) {
    return { error: 'calibration store contains an invalid rule identifier' };
  }
  if (KNOWN_FIXTURE_RULE_KEYS.has(trimmedRuleId)) {
    return { error: `calibration store contains fixture-polluted rule "${trimmedRuleId}"` };
  }
  if (!isPlainObject(raw)) return { error: `calibration entry for "${trimmedRuleId}" must be an object` };
  for (const k of ['weight', 'threshold', 'slope', 'fpRatio', 'suppressibleRatio']) {
    if (raw[k] !== undefined && !isUnitNumber(raw[k])) {
      return { error: `rule "${trimmedRuleId}" field "${k}" must be a finite number in [0, 1]` };
    }
  }
  if (raw.intercept !== undefined && (typeof raw.intercept !== 'number' || !Number.isFinite(raw.intercept) || raw.intercept < -1 || raw.intercept > 1)) {
    return { error: `rule "${trimmedRuleId}" field "intercept" must be a finite number in [-1, 1]` };
  }
  const samples = raw.sampleCount ?? raw.samples ?? raw.totalDismissals;
  if (samples !== undefined && !isNonNegInt(samples)) return { error: `rule "${trimmedRuleId}" sample count must be a non-negative integer` };

  let buckets = null;
  if (raw.buckets !== undefined) {
    const res = validateBuckets(raw.buckets);
    if (res.error) return { error: `rule "${trimmedRuleId}": ${res.error}` };
    buckets = res.buckets;
  }
  let weight = raw.weight;
  if (weight === undefined && raw.slope === undefined && !buckets) {
    weight = computeCalibratedWeight(raw);
  }
  if (weight === undefined && raw.slope === undefined && !buckets) {
    return { error: `rule "${trimmedRuleId}" has no valid slope, weight, or buckets` };
  }
  const entry = {
    ...(weight !== undefined && { weight }),
    ...(raw.slope !== undefined && { slope: raw.slope }),
    ...(raw.intercept !== undefined && { intercept: raw.intercept }),
    ...(raw.threshold !== undefined && { threshold: raw.threshold }),
    ...(buckets && { buckets }),
    ...(samples !== undefined && { sampleCount: samples }),
  };
  return { ruleId: trimmedRuleId, entry, samples: samples || 0 };
}

function extractRules(parsed) {
  const source = parsed.rules ?? parsed.ruleCalibrations ?? parsed.recommendations;
  if (!source || typeof source !== 'object') return { error: 'calibration store is missing rules/recommendations' };
  const pairs = Array.isArray(source)
    ? source.map((item) => [isPlainObject(item) ? (item.ruleId ?? item.rule) : null, item])
    : Object.entries(source);

  const rules = Object.create(null);
  let ruleSampleSum = 0;
  for (const [ruleId, raw] of pairs) {
    const res = normalizeRuleEntry(raw, ruleId);
    if (res.error) return { error: res.error };
    rules[res.ruleId] = res.entry;
    ruleSampleSum += res.samples;
  }
  return { rules, ruleCount: Object.keys(rules).length, ruleSampleSum };
}

function readStoreFile(storePath) {
  if (!storePath || typeof storePath !== 'string') return { fail: notChecked('calibration store path is missing or invalid') };
  let stat;
  try { stat = fs.statSync(storePath); } catch (err) {
    const code = err && err.code;
    return { fail: notChecked(code === 'ENOENT' ? 'calibration store file not found' : `calibration store unreadable (${code || 'stat failed'})`) };
  }
  if (!stat.isFile()) return { fail: notChecked('calibration store path is not a regular file') };
  if (stat.size <= 0 || stat.size > MAX_STORE_BYTES) return { fail: notChecked(stat.size <= 0 ? 'calibration store file is empty' : 'calibration store file exceeds size limit') };
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(storePath, 'utf8')); } catch (err) {
    const label = err && err.code ? `unreadable (${err.code})` : `corrupt JSON (${(err && err.message) || 'parse error'})`;
    return { fail: notChecked(`calibration store ${label}`) };
  }
  return isPlainObject(parsed) ? { parsed } : { fail: notChecked('calibration store root must be a JSON object') };
}

function checkFreshness(parsed, nowMs, maxAgeDays) {
  const tsMs = parseTimestampMs(parsed);
  if (tsMs === null) return { fail: notChecked('calibration store missing valid trainedAt/generatedAt timestamp') };
  const rawAge = (nowMs - tsMs) / MS_PER_DAY;
  if (rawAge < -1) return { fail: notChecked('calibration store timestamp is in the future') };
  const ageDays = round4(Math.max(0, rawAge));
  if (ageDays > maxAgeDays) return { fail: notChecked(`calibration store is stale (${ageDays}d > ${maxAgeDays}d)`, { stale: true, ageDays }) };
  return { tsMs, ageDays };
}

function loadCalibrationStore(storePath, options = {}) {
  const maxAgeDays = options.maxAgeDays !== undefined ? options.maxAgeDays : DEFAULT_MAX_AGE_DAYS;
  const minSamples = options.minSamples !== undefined ? options.minSamples : DEFAULT_MIN_SAMPLES;
  if (typeof maxAgeDays !== 'number' || !Number.isFinite(maxAgeDays) || maxAgeDays < 0) return notChecked('invalid maxAgeDays option');
  if (!isNonNegInt(minSamples)) return notChecked('invalid minSamples option');
  const nowMs = options.now !== undefined ? new Date(options.now).getTime() : Date.now();
  if (!Number.isFinite(nowMs)) return notChecked('invalid now option');

  const loaded = readStoreFile(storePath);
  if (loaded.fail) return loaded.fail;
  const { parsed } = loaded;
  if (Array.isArray(parsed.notChecked) && parsed.notChecked.length > 0) {
    const first = parsed.notChecked[0];
    return notChecked(`upstream trainer reported NOT CHECKED: ${(first && first.reason) || 'upstream input unavailable'}`);
  }
  const fresh = checkFreshness(parsed, nowMs, maxAgeDays);
  if (fresh.fail) return fresh.fail;

  const globalThreshold = parsed.threshold ?? parsed.blockThreshold;
  if (globalThreshold !== undefined && !isUnitNumber(globalThreshold)) return notChecked('calibration store threshold must be a finite number in [0, 1]');

  const extracted = extractRules(parsed);
  if (extracted.error) return notChecked(extracted.error);
  const topSamples = parsed.sampleCount ?? parsed.totalSamples ?? parsed.samples;
  if (topSamples !== undefined && !isNonNegInt(topSamples)) return notChecked('calibration store sampleCount must be a non-negative integer');
  const sampleCount = topSamples !== undefined ? topSamples : extracted.ruleSampleSum;

  if (sampleCount <= 0) return notChecked('calibration store has zero samples', { sampleCount: 0 });
  if (sampleCount < minSamples) return notChecked(`insufficient calibration samples (${sampleCount} < ${minSamples})`, { sampleCount });
  if (extracted.ruleCount === 0) return notChecked('calibration store contains no rule calibrations', { sampleCount });

  return {
    status: 'PASSED', loaded: true, stale: false, ageDays: fresh.ageDays,
    ruleCount: extracted.ruleCount, sampleCount,
    calibration: {
      trainedAt: new Date(fresh.tsMs).toISOString(),
      threshold: globalThreshold !== undefined ? globalThreshold : null,
      sampleCount,
      rules: extracted.rules,
    },
  };
}

function matchBucket(rawScore, buckets) {
  for (let i = 0; i < buckets.length; i += 1) {
    const b = buckets[i];
    const next = buckets[i + 1];
    const upperOk = next && next.min === b.max ? rawScore < b.max : rawScore <= b.max;
    if (rawScore >= b.min && upperOk) return b.calibrated;
  }
  return null;
}

function applyCalibratedConfidence(rawScore, ruleId, loadedStore) {
  if (!isUnitNumber(rawScore)) return { score: rawScore, calibrated: false, status: 'NOT CHECKED', reason: 'rawScore must be a finite number in [0, 1]' };
  if (!loadedStore || loadedStore.status !== 'PASSED' || !loadedStore.loaded || !loadedStore.calibration) {
    return { score: rawScore, calibrated: false, status: 'NOT CHECKED', reason: (loadedStore && loadedStore.reason) || 'calibration store is not loaded' };
  }
  const trimmedRuleId = typeof ruleId === 'string' ? ruleId.trim() : '';
  if (!trimmedRuleId || FORBIDDEN_KEYS.has(trimmedRuleId)) {
    return { score: rawScore, calibrated: false, status: 'NOT CHECKED', reason: 'ruleId is missing or invalid' };
  }
  const rules = loadedStore.calibration.rules;
  const entry = rules && Object.prototype.hasOwnProperty.call(rules, trimmedRuleId) ? rules[trimmedRuleId] : null;
  if (!entry) return { score: rawScore, calibrated: false, status: 'NOT CHECKED', ruleId: trimmedRuleId, reason: `no calibration entry for rule "${trimmedRuleId}"` };

  let score;
  if (Array.isArray(entry.buckets) && entry.buckets.length > 0) {
    const matched = matchBucket(rawScore, entry.buckets);
    if (matched === null) return { score: rawScore, calibrated: false, status: 'NOT CHECKED', ruleId: trimmedRuleId, reason: 'rawScore outside calibration buckets' };
    score = round4(clamp01(matched));
  } else if (typeof entry.slope === 'number') {
    score = round4(clamp01(rawScore * entry.slope + (typeof entry.intercept === 'number' ? entry.intercept : 0)));
  } else if (typeof entry.weight === 'number') {
    score = round4(clamp01(rawScore * entry.weight));
  } else {
    return { score: rawScore, calibrated: false, status: 'NOT CHECKED', ruleId: trimmedRuleId, reason: 'rule entry lacks calibration parameters' };
  }
  return { score, calibrated: true, status: 'PASSED', ruleId: trimmedRuleId };
}

function evaluateTrainerNightlyHonesty(runSummary, options = {}) {
  if (!isPlainObject(runSummary)) {
    return { status: 'NOT CHECKED', passed: false, storeWritten: false, sampleCount: 0, validRules: 0, errorCount: 0, reasons: ['nightly run summary is missing or invalid'] };
  }
  const minSamples = isNonNegInt(options.minSamples) && options.minSamples > 0 ? options.minSamples : 1;
  const errors = Array.isArray(runSummary.errors) ? runSummary.errors.filter(Boolean) : [];
  const notCheckedItems = Array.isArray(runSummary.notChecked) ? runSummary.notChecked.filter(Boolean) : [];
  const storeWritten = runSummary.storeWritten === true;
  const sampleCount = isNonNegInt(runSummary.sampleCount) ? runSummary.sampleCount : 0;
  const validRules = isNonNegInt(runSummary.validRules) ? runSummary.validRules : 0;

  const reasons = [];
  for (const e of errors) reasons.push(`error: ${typeof e === 'string' ? e : (e.message || String(e))}`);
  for (const n of notCheckedItems) reasons.push(`not checked: ${typeof n === 'string' ? n : (n.reason || n.input || 'unspecified')}`);
  if (!isNonNegInt(runSummary.sampleCount) || sampleCount === 0) reasons.push('sampleCount is 0 or missing');
  else if (sampleCount < minSamples) reasons.push(`sampleCount (${sampleCount}) below minimum (${minSamples})`);
  if (!isNonNegInt(runSummary.validRules) || validRules === 0) reasons.push('validRules is 0 or missing');
  if (!storeWritten) reasons.push('calibration store was not written');

  let status = 'PASSED';
  if (errors.length > 0 || (!storeWritten && sampleCount > 0 && notCheckedItems.length === 0)) status = 'BLOCKED';
  else if (reasons.length > 0) status = 'NOT CHECKED';

  return { status, passed: status === 'PASSED', storeWritten, sampleCount, validRules, errorCount: errors.length, reasons };
}

function toIsoOrInvalid(val) {
  if (val === null || val === undefined) return { ok: true, value: null };
  if (val instanceof Date) return Number.isFinite(val.getTime()) ? { ok: true, value: val.toISOString() } : { ok: false };
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? { ok: true, value: new Date(ms).toISOString() } : { ok: false };
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    const d = new Date(val);
    return Number.isFinite(d.getTime()) ? { ok: true, value: d.toISOString() } : { ok: false };
  }
  return { ok: false };
}

function sanitizeReasonBreakdown(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (!isPlainObject(raw)) return { ok: false };
  const clean = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(k.trim()) || !isNonNegInt(v)) return { ok: false };
    clean[k] = v;
  }
  return { ok: true, value: clean };
}

function sanitizeDismissalStats(rawStats) {
  if (!Array.isArray(rawStats)) {
    return {
      stats: [],
      fixtureRecordsExcluded: { count: 0, keys: {} },
      corruptRecordsExcluded: 1,
      notChecked: [{
        input: 'finding_dismissals',
        reason: 'finding_dismissals input must be an array (non_array_input)',
      }],
    };
  }
  const stats = [];
  const fixtureKeys = {};
  let fixtureCount = 0;
  let corruptRecordsExcluded = 0;
  for (const raw of rawStats) {
    const rule = isPlainObject(raw) && typeof raw.rule === 'string' ? raw.rule.trim() : '';
    if (!rule || FORBIDDEN_KEYS.has(rule)) {
      corruptRecordsExcluded += 1;
      continue;
    }
    if (KNOWN_FIXTURE_RULE_KEYS.has(rule)) {
      fixtureKeys[rule] = (fixtureKeys[rule] || 0) + 1;
      fixtureCount += 1;
      continue;
    }
    const breakdown = sanitizeReasonBreakdown(raw.reasonBreakdown);
    const firstSeen = toIsoOrInvalid(raw.firstSeenAt);
    const lastSeen = toIsoOrInvalid(raw.lastSeenAt);
    const scansOk = raw.uniqueScans === undefined || raw.uniqueScans === null || isNonNegInt(raw.uniqueScans);
    if (!isNonNegInt(raw.totalDismissals) || !isNonNegInt(raw.uniqueIps) || !scansOk
      || !breakdown.ok || !firstSeen.ok || !lastSeen.ok) {
      corruptRecordsExcluded += 1;
      continue;
    }
    stats.push({
      rule,
      totalDismissals: raw.totalDismissals,
      uniqueScans: raw.uniqueScans !== undefined ? raw.uniqueScans : null,
      uniqueIps: raw.uniqueIps,
      reasonBreakdown: breakdown.value,
      firstSeenAt: firstSeen.value,
      lastSeenAt: lastSeen.value,
    });
  }
  const notChecked = [];
  if (fixtureCount > 0) {
    const named = Object.entries(fixtureKeys).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} (${n})`).join(', ');
    notChecked.push({
      input: 'finding_dismissals',
      reason: `finding_dismissals holds ${fixtureCount} fixture-polluted record(s) (${named}); excluded from calibration`,
    });
  }
  if (corruptRecordsExcluded > 0) {
    notChecked.push({
      input: 'finding_dismissals',
      reason: `finding_dismissals contained ${corruptRecordsExcluded} corrupt record(s) that were rejected`,
    });
  }
  return {
    stats,
    fixtureRecordsExcluded: { count: fixtureCount, keys: fixtureKeys },
    corruptRecordsExcluded,
    notChecked,
  };
}

function isUnsetDatabaseUrl(val) {
  if (typeof val !== 'string') return true;
  const trimmed = val.trim();
  return !trimmed || /^\$\{\{\s*secrets\.[A-Z0-9_]+\s*\}\}$/.test(trimmed);
}

async function loadDismissalsStore(opts = {}) {
  const sinceDays = opts.sinceDays || 90;
  const env = opts.env || process.env;
  const input = 'finding_dismissals';
  const emptyMeta = { loadedStore: null, fixtureRecordsExcluded: { count: 0, keys: {} }, corruptRecordsExcluded: 0 };

  if (opts.storePath !== undefined && typeof opts.statsByRule !== 'function') {
    const loaded = loadCalibrationStore(opts.storePath, { now: opts.now, maxAgeDays: opts.maxAgeDays, minSamples: opts.minSamples });
    const nc = loaded.status === 'PASSED' ? [] : [{ input: 'calibration_store', reason: loaded.reason }];
    return { status: loaded.status, stats: [], ...emptyMeta, loadedStore: loaded, notChecked: nc };
  }

  let statsByRule = null;
  if (typeof opts.statsByRule === 'function') {
    statsByRule = opts.statsByRule;
  } else if (isUnsetDatabaseUrl(env.DATABASE_URL)) {
    return { status: 'NOT CHECKED', stats: [], ...emptyMeta, notChecked: [{ input, reason: 'DATABASE_URL is not set, so no finding_dismissals were read' }] };
  } else {
    try {
      const make = typeof opts._makeReader === 'function' ? opts._makeReader : opts.makeDefaultReader;
      if (typeof make !== 'function') throw new Error('no finding_dismissals reader configured');
      statsByRule = make({ databaseUrl: env.DATABASE_URL, fetchImpl: opts.fetchImpl });
      if (typeof statsByRule !== 'function') throw new Error('the reader exports no statsByRule');
    } catch (err) {
      const msg = sanitizeErrorMessage(err);
      return {
        status: 'NOT CHECKED', stats: [], ...emptyMeta,
        notChecked: [{ input, reason: `the finding_dismissals store could not be read (${msg}), so no finding_dismissals were read` }],
      };
    }
  }

  let rawStats;
  try {
    rawStats = await statsByRule(sinceDays);
    if (!Array.isArray(rawStats)) throw new Error('statsByRule returned no list');
  } catch (err) {
    const msg = sanitizeErrorMessage(err);
    if (typeof opts.warnOnce === 'function') opts.warnOnce(`statsByRule failed: ${msg}`);
    return {
      status: 'NOT CHECKED', stats: [], ...emptyMeta,
      notChecked: [{ input, reason: `reading finding_dismissals failed (${msg})` }],
    };
  }

  const clean = sanitizeDismissalStats(rawStats);
  return {
    status: clean.notChecked.length > 0 ? 'NOT CHECKED' : 'PASSED',
    stats: clean.stats,
    loadedStore: null,
    notChecked: clean.notChecked,
    fixtureRecordsExcluded: clean.fixtureRecordsExcluded,
    corruptRecordsExcluded: clean.corruptRecordsExcluded,
  };
}

module.exports = {
  DEFAULT_MAX_AGE_DAYS, DEFAULT_MIN_SAMPLES, MAX_STORE_BYTES, KNOWN_FIXTURE_RULE_KEYS,
  computeCalibratedWeight, sanitizeErrorMessage, sanitizeDismissalStats, loadDismissalsStore,
  loadCalibrationStore, applyCalibratedConfidence, evaluateTrainerNightlyHonesty,
};
