'use strict';

/**
 * DOCS SITE — the one definition of "this Markdown file belongs to a docs-site generator".
 *
 * Git hosts render a leading `/` in repository Markdown against the repository root, so `[x](/docs/a.md)`
 * is a file path. A docs site (Docusaurus, VitePress, MkDocs, ...) renders the same text as a site ROUTE,
 * which is not a file. A rule that checks root-absolute links asks here first.
 *
 * The generator is detected from config files in the Markdown file's own directory or any ancestor up to
 * and including the repository root. Segments and file names, never substrings.
 */
const fs = require('fs');
const path = require('path');

const MARKER_FILES = [
  /^docusaurus\.config\.[cm]?[jt]s$/,
  /^mkdocs\.ya?ml$/,
  /^_config\.ya?ml$/, // Jekyll
  /^book\.toml$/, // mdBook
  /^hugo\.(toml|ya?ml|json)$/,
  /^(docs|mint)\.json$/, // Mintlify
  /^\.gitbook\.ya?ml$/,
  /^theme\.config\.[cm]?[jt]sx?$/, // Nextra
];
// Docsify has no config file: its page is index.html beside the sidebar Markdown.
const DOCSIFY_SIDEBAR = '_sidebar.md';
const MARKER_DIRS = ['.vitepress'];
const ASTRO_CONFIG = /^astro\.config\.[cm]?[jt]s$/;
const HUGO_LEGACY_CONFIG = /^config\.(toml|ya?ml|json)$/;

function entriesOf(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

/** True when `dir` itself holds a docs-site generator's config. */
function dirHoldsDocsSite(dir) {
  const entries = entriesOf(dir);
  const has = (name, wantDir) => entries.some((e) => e.name === name && e.isDirectory() === wantDir);
  for (const e of entries) {
    if (e.isFile() && MARKER_FILES.some((re) => re.test(e.name))) return true;
    if (e.isDirectory() && MARKER_DIRS.includes(e.name)) return true;
    if (e.isFile() && ASTRO_CONFIG.test(e.name) && (has('content', true) || has('src', true))) return true;
    if (e.isFile() && HUGO_LEGACY_CONFIG.test(e.name) && has('content', true)) return true;
    if (e.isFile() && e.name === DOCSIFY_SIDEBAR && has('index.html', false)) return true;
  }
  return false;
}

/**
 * Does the Markdown file at `fileAbs` (inside `projectRoot`) belong to a docs site?
 */
function isDocsSiteMarkdown(projectRoot, fileAbs) {
  const root = path.resolve(projectRoot);
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  let dir = path.dirname(path.resolve(fileAbs));
  if (dir !== root && !dir.startsWith(rootPrefix)) return false;
  for (;;) {
    if (dirHoldsDocsSite(dir)) return true;
    if (dir === root) return false;
    const parent = path.dirname(dir);
    if (parent === dir || (parent !== root && !parent.startsWith(rootPrefix))) return false;
    dir = parent;
  }
}

module.exports = { isDocsSiteMarkdown, dirHoldsDocsSite };
