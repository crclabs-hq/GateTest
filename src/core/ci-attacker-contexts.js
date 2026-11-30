'use strict';

/**
 * The `github.event.*` fields an outsider can fill with shell metacharacters:
 * the ONE list ci-security's shell-injection rule judges an interpolated
 * `${{ ... }}` by. It follows GitHub's own "Security hardening for GitHub
 * Actions" guidance (script injections: titles, bodies, head refs and labels,
 * commit messages and author names / e-mails, page names, repository
 * descriptions of a fork).
 *
 * A field NOT on the list is not reported. The earlier rule worked the other
 * way round (every `github.event.*` leaf except a SHA, a number or an id was
 * reported) and judged 0 true positives / 12 false positives on the holdout:
 * a repository's own name, a boolean computed from two repository names, an
 * `inputs.*` a maintainer typed. Admins and owners set those fields; attackers
 * cannot. `inputs.*` has its own trust rules in ci-security.js and is not
 * decided here.
 *
 * `leaf` is the path after `github.event.`, array indexes already cut
 * (`commits[0].message` reaches here as `commits`).
 */

// Anything under the base repository is set by its admins and owners.
const OWNER_CONTROLLED_RE = /^repository\./;

const ATTACKER_CONTROLLED = [
  // Free text an outsider writes: issue / PR / discussion titles, every body, a commit or head-commit message,
  // a wiki page name, the display title of a run, a fork's description and homepage.
  /(?:^|\.)(?:title|body|message|page_name|display_title|head_branch|description|homepage)$/,
  // Commit and author identity: names and e-mail addresses are chosen by whoever made the commit.
  /(?:^|\.)(?:author|committer)\.(?:name|email)$/,
  // The head of a pull request is the fork's: its branch name, label and default branch.
  /(?:^|\.)head\.(?:ref|label)$/,
  /(?:^|\.)head(?:\.repo|_repository)\.default_branch$/,
  // Arrays whose elements carry the free text above (`commits[*].message`, `pages[*].page_name`).
  /(?:^|\.)(?:commits|pages)$/,
  // A repository_dispatch payload is arbitrary data.
  /^client_payload(?:\.|$)/,
  // A release's name and tag.
  /^release\.(?:name|tag_name)$/,
  // A fork's repository and owner names are the fork owner's choice (a `${{ }}` in a shell is theirs).
  /(?:^|\.)head\.repo\.(?:full_name|name)$/,
  /(?:^|\.)head\.user\.login$/,
  // An edited issue or PR carries the text it replaced: `changes.title.from`, `changes.body.from`.
  /^changes\.(?:[\w-]+\.)*from$/,
];

/**
 * `github['event']['pull_request']['title']` and `pull_request.head['ref']` read the same field as the dotted
 * form; `commits[0].message` and `pull_requests[*].head.ref` read an element of an array. Written the dotted way
 * so one allow-list judges every spelling.
 */
function normaliseContextExpr(expr) {
  return String(expr)
    .replace(/\[\s*(['"])([\w-]+)\1\s*\]/g, '.$2')
    .replace(/\[\s*(?:\d+|\*)\s*\]/g, '');
}

/** Is `github.event.<leaf>` a value an outsider controls? */
function isAttackerControlledEventLeaf(leaf) {
  if (typeof leaf !== 'string' || !leaf) return false;
  if (OWNER_CONTROLLED_RE.test(leaf)) return false;
  return ATTACKER_CONTROLLED.some((re) => re.test(leaf));
}

module.exports = { isAttackerControlledEventLeaf, normaliseContextExpr, ATTACKER_CONTROLLED };
