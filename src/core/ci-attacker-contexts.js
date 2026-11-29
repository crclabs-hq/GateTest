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
];

/** Is `github.event.<leaf>` a value an outsider controls? */
function isAttackerControlledEventLeaf(leaf) {
  if (typeof leaf !== 'string' || !leaf) return false;
  if (OWNER_CONTROLLED_RE.test(leaf)) return false;
  return ATTACKER_CONTROLLED.some((re) => re.test(leaf));
}

module.exports = { isAttackerControlledEventLeaf, ATTACKER_CONTROLLED };
