'use strict';

/**
 * "owner/repo", a repository URL (https://host/owner/repo[.git][/...]) or a
 * git@host:owner/repo.git address, to the /score path. The charset matches
 * /api/score (letters, digits, `_`, `.`, `-`), so what the form accepts is
 * exactly what the page can look up. Returns null for anything else: the form
 * says so rather than sending the visitor to a page that cannot answer.
 */
const PART = /^[A-Za-z0-9_.-]+$/;

function parseRepo(input) {
  let s = String(input == null ? '' : input).trim();
  if (!s) return null;
  s = s.replace(/^git@[^:]+:/, '').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, '').replace(/[?#].*$/, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (!PART.test(owner) || !PART.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { owner, repo, path: `/score/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` };
}

module.exports = { parseRepo };
