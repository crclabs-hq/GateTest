'use strict';
/**
 * AWS IAM trust policies for GitHub's OIDC provider (token.actions.githubusercontent.com)
 * that any GitHub repository can assume: the `:sub` condition is missing, or is
 * `*` / `repo:*` / a wildcard owner. Source: Datadog Security Labs, "IAM role
 * can be assumed by any GitHub Action".
 *
 * Works on the text of ONE Terraform block (a role resource or an
 * aws_iam_policy_document data source) in any of the forms a trust policy takes:
 * `jsonencode({...})`, a heredoc / string of JSON, or `condition { }` blocks.
 * Not covered: a `:sub` assembled from a variable or `merge()` (reported as
 * not judged by silence), and trust policies built across several blocks.
 */

const GH_OIDC = 'token.actions.githubusercontent.com';

/** Quoted strings in a value: `"a"` or `["a", "b"]`; interpolated ones are returned flagged. */
function valuesOf(text) {
  return [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
}

/** Is `v` a sub that any repository (or any owner) can satisfy? Interpolated values are not judged. */
function isWildcardSub(v) {
  if (v.includes('${')) return false;
  if (v === '*' || v === 'repo:*') return true;
  return /^repo:\*(?:[/:]|$)/.test(v); // repo:*/name, repo:*:ref... wildcard owner
}

/** Every `:sub` entry in the block: [{ index, values }]. */
function subEntries(text) {
  const out = [];
  // jsonencode / JSON / HCL map:  "<key>:sub" = "x"  |  "<key>:sub": ["x"]
  for (const m of text.matchAll(/"[^"\n]*:sub"\s*[:=]\s*(\[[^\]]*\]|"(?:[^"\\]|\\.)*")/g)) {
    out.push({ index: m.index, values: valuesOf(m[1]) });
  }
  // data "aws_iam_policy_document":  condition { variable = "...:sub"  values = [...] }
  for (const m of text.matchAll(/condition\s*\{([^}]*)\}/g)) {
    const body = m[1];
    if (!/variable\s*=\s*"[^"\n]*:sub"/.test(body)) continue;
    const vals = /values\s*=\s*(\[[^\]]*\]|"[^"]*")/.exec(body);
    out.push({ index: m.index, values: vals ? valuesOf(vals[1]) : [] });
  }
  return out;
}

/**
 * @param {string} text   the block's text (comments blanked, strings and heredocs kept)
 * @param {string[]} providerRefs  extra spellings of the GitHub provider (e.g. `aws_iam_openid_connect_provider.github`)
 * @returns {{ kind: 'wildcard-sub'|'missing-sub', index: number, value?: string }[]}
 */
function oidcTrustIssues(text, providerRefs = []) {
  const trusts = text.includes(GH_OIDC) || providerRefs.some((r) => text.includes(r));
  if (!trusts) return [];
  const subs = subEntries(text);
  if (subs.length === 0) return [{ kind: 'missing-sub', index: Math.max(0, text.indexOf(GH_OIDC)) }];
  const issues = [];
  for (const s of subs) {
    const bad = s.values.find(isWildcardSub);
    if (bad !== undefined) issues.push({ kind: 'wildcard-sub', index: s.index, value: bad });
  }
  return issues;
}

module.exports = { oidcTrustIssues, isWildcardSub, GH_OIDC };
