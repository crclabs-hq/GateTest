'use strict';
/**
 * The finding-labels contract (ADR-025): ONE validator over docs/contracts/finding-labels.v1.schema.json
 * and the fixture beside it, imported by this repo's contract test, by the intake handler (stage 2) and by
 * the host's own contract test, so no one hand-copies the contract.
 *
 * validateBatch(batch) returns a list of "<keyword> <path>" strings (empty = valid). Structure comes from the
 * schema (a subset validator that throws on any keyword it does not implement: no silent pass); the
 * evidence/label pairing and the marker membership come from the lists the engine already owns
 * (INLINE_MARKERS, foreign MARKERS): a new marker needs no schema change.
 */

const fs = require('fs');
const path = require('path');
const { INLINE_MARKERS } = require('./inline-markers');
const { MARKERS } = require('./foreign-markers');

const CONTRACT_DIR = path.join(__dirname, '..', '..', 'docs', 'contracts');
const SCHEMA_FILE = 'finding-labels.v1.schema.json';
const FIXTURE_FILE = 'finding-labels.v1.json';

const KNOWN = new Set(['$schema', '$id', 'title', 'description', 'type', 'required', 'properties', 'enum', 'const',
  'pattern', 'minimum', 'maxItems', 'minItems', 'items']);

const typeOk = (t, v) => {
  if (t === 'object') return v !== null && typeof v === 'object' && !Array.isArray(v);
  if (t === 'array') return Array.isArray(v);
  if (t === 'integer') return Number.isInteger(v);
  return typeof v === t;
};

function validate(s, v, at, errs) {
  for (const k of Object.keys(s)) if (!KNOWN.has(k)) throw new Error(`unsupported schema keyword ${k}`);
  if (s.type && !typeOk(s.type, v)) { errs.push(`type ${at}`); return; }
  if ('const' in s && v !== s.const) errs.push(`const ${at}`);
  if (s.enum && !s.enum.includes(v)) errs.push(`enum ${at}`);
  if (s.pattern && !new RegExp(s.pattern).test(v)) errs.push(`pattern ${at}`);
  if (s.minimum !== undefined && v < s.minimum) errs.push(`minimum ${at}`);
  if (s.minItems !== undefined && Array.isArray(v) && v.length < s.minItems) errs.push(`minItems ${at}`);
  if (s.maxItems !== undefined && Array.isArray(v) && v.length > s.maxItems) errs.push(`maxItems ${at}`);
  if (s.items && Array.isArray(v)) v.forEach((x, i) => validate(s.items, x, `${at}[${i}]`, errs));
  if (s.required && typeOk('object', v)) for (const r of s.required) if (!(r in v)) errs.push(`required ${at}.${r}`);
  if (s.properties && typeOk('object', v)) {
    for (const [k, sub] of Object.entries(s.properties)) if (k in v) validate(sub, v[k], `${at}.${k}`, errs);
  }
}

const readJson = (file) => JSON.parse(fs.readFileSync(path.join(CONTRACT_DIR, file), 'utf8'));
const loadSchema = () => readJson(SCHEMA_FILE);
const loadFixture = () => readJson(FIXTURE_FILE);

/** Marker names a label may cite: the module markers and the foreign table's keys. */
const knownMarker = (name) => INLINE_MARKERS.includes(name) || Object.prototype.hasOwnProperty.call(MARKERS, name);

/** `tp` needs a fix-* evidence; `fp` needs gatetestignore or a marker (a marker cannot prove a true positive). */
function pairingAndMarker(label, at, errs) {
  const ev = label.evidence;
  if (typeof ev !== 'string' || (label.label !== 'tp' && label.label !== 'fp')) return;
  const isFix = ev.startsWith('fix-');
  const isShield = ev === 'gatetestignore' || ev === 'error-ok' || ev.startsWith('inline-marker:');
  if ((label.label === 'tp' && !isFix) || (label.label === 'fp' && !isShield)) errs.push(`pairing ${at}`);
  const named = ev === 'error-ok' ? 'error-ok' : ev.startsWith('inline-marker:') ? ev.slice('inline-marker:'.length) : null;
  if (named !== null && !knownMarker(named)) errs.push(`marker ${at}.evidence`);
}

const UNTRUSTED_WEIGHT_SCALE = 0.25;
const NEARBY_RE = /^fix-touched-nearby\(([1-9]|10)\)$/;
const parseNearby = (ev) => { const m = NEARBY_RE.exec(String(ev || '')); return m ? Number(m[1]) : null; };

/** Canonical write-time label weight (ADR-025); untrusted scans scale by 0.25. */
function evidenceWeight(ev, trusted = true) {
  const n = parseNearby(ev);
  const base = ev === 'fix-touched-line' ? 1.0
    : n !== null ? (n <= 3 ? 0.5 : 0.25)
      : (ev === 'gatetestignore' || ev === 'error-ok' || String(ev).startsWith('inline-marker:')) ? 0.5 : 0;
  return trusted === true ? base : base * UNTRUSTED_WEIGHT_SCALE;
}

/** @returns {string[]} errors, empty when the batch is valid */
function validateBatch(batch, schema = loadSchema()) {
  const errs = [];
  validate(schema, batch, '$', errs);
  if (errs.length === 0) batch.labels.forEach((l, i) => pairingAndMarker(l, `$.labels[${i}]`, errs));
  return errs;
}

module.exports = {
  validateBatch, validate, loadSchema, loadFixture, knownMarker,
  parseNearby, evidenceWeight, UNTRUSTED_WEIGHT_SCALE, CONTRACT_DIR,
};
