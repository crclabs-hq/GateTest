'use strict';
/**
 * The weekly unseen holdout list (ADR-034 section 2, tier 7): its one reader and
 * its one validator (Doctrine 4). scripts/holdout-scan.js and the schema test
 * both go through here, so a list the scanner would accept is a list the test
 * accepts.
 */

const fs = require('fs');
const path = require('path');

const LIST_PATH = path.join(__dirname, '..', '..', 'reliability-corpus', 'holdout', 'list.json');
const LANGUAGES = ['js-ts', 'python', 'go', 'java', 'php-wordpress', 'terraform'];
const SHA_RE = /^[0-9a-f]{40}$/;
const URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ID_RE = /^[A-Za-z0-9_.-]+_[A-Za-z0-9_.-]+$/;

/** Every reason the list is not usable; an empty array means it is. */
function validateList(list) {
  const bad = [];
  if (!list || !Array.isArray(list.repos) || !list.repos.length) return ['repos must be a non-empty array'];
  const seen = new Set();
  for (const r of list.repos) {
    const at = `repos[${r && r.id}]`;
    if (!r || !ID_RE.test(String(r.id))) bad.push(`${at}: id must be owner_name`);
    else if (seen.has(r.id)) bad.push(`${at}: duplicate id`);
    else seen.add(r.id);
    if (!r || !URL_RE.test(String(r.url))) bad.push(`${at}: url must be https://github.com/owner/name`);
    else if (r.id !== r.url.replace('https://github.com/', '').replace('/', '_')) bad.push(`${at}: id does not match the url`);
    if (!r || !SHA_RE.test(String(r.sha))) bad.push(`${at}: sha must be a full 40-hex commit id`);
    if (!r || !LANGUAGES.includes(r.language)) bad.push(`${at}: language must be one of ${LANGUAGES.join(', ')}`);
  }
  const retired = new Set(list.retired || []);
  for (const id of seen) if (retired.has(id)) bad.push(`repos[${id}]: is in the retired pool, so it was already judged and may not be reused`);
  return bad;
}

/** Read and validate; throws with every reason so a bad list is NOT CHECKED, never a partial scan. */
function readList(file = LIST_PATH) {
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bad = validateList(list);
  if (bad.length) throw new Error(`holdout list is not usable: ${bad.join('; ')}`);
  return list;
}

module.exports = { LIST_PATH, LANGUAGES, SHA_RE, validateList, readList };
