'use strict';
/**
 * The estate registry's one reader (ADR-012). The list lives in
 * website/app/data/estate-repos.json; the sweep route, the first-party flywheel
 * feed and the tests all go through here, so there is one answer to "is this
 * repository ours".
 */
const data = require('../data/estate-repos.json');

const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Canonical key for a repository on a host: lower-case, `host:owner/name`. */
function estateKey(host, repo) {
  return `${String(host || '').toLowerCase()}:${String(repo || '').toLowerCase()}`;
}

/**
 * The registry's problems as sentences (empty when sound): malformed repo,
 * missing host or brand, a duplicate, an IPv4 address anywhere in an entry.
 */
function validateRegistry(doc) {
  const problems = [];
  const repos = doc && Array.isArray(doc.repos) ? doc.repos : null;
  if (!repos || repos.length === 0) return ['registry has no repos[]'];
  const seen = new Set();
  repos.forEach((e, i) => {
    const at = `repos[${i}]`;
    if (!e || typeof e !== 'object') { problems.push(`${at} is not an object`); return; }
    if (typeof e.host !== 'string' || !e.host) problems.push(`${at} has no host`);
    if (typeof e.repo !== 'string' || !REPO_RE.test(e.repo)) problems.push(`${at} repo is not owner/name`);
    if (typeof e.brand !== 'string' || !e.brand) problems.push(`${at} has no brand`);
    if (e.site !== undefined && !/^https:\/\/[^\s/]+$/.test(String(e.site))) problems.push(`${at} site must be an https origin`);
    if (/\b\d{1,3}(\.\d{1,3}){3}\b/.test(JSON.stringify(e))) problems.push(`${at} carries an IP address`);
    const key = estateKey(e.host, e.repo);
    if (seen.has(key)) problems.push(`${at} duplicates ${key}`);
    seen.add(key);
  });
  return problems;
}

/** @returns {Array<{host:string, repo:string, brand:string, site?:string}>} */
function estateRepos(doc = data) {
  return doc.repos.map((e) => ({ ...e }));
}

/** The registry entry for a queued job's repository, or null (unknown is not estate). */
function findEstateRepo(host, repo, doc = data) {
  const key = estateKey(host, repo);
  return estateRepos(doc).find((e) => estateKey(e.host, e.repo) === key) || null;
}

module.exports = { estateRepos, findEstateRepo, validateRegistry, estateKey };
