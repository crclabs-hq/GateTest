'use strict';

/**
 * WordPress.org review-team rejection checks the AST engine does not cover (GT-C.20).
 *
 * Token-based (the repo's PHP lexer, `ast-php-lexer.js`), never regex over code.
 * Every finding is ADVISORY: none of these rules has a measured ledger standing,
 * so none can block (Doctrine 16). Each carries the public guideline it maps to.
 * The checks the engine already owns (ABSPATH guard, output escaping, unauthenticated
 * mutation, SQL, licence headers) stay in wp-release-certifier.js: one definition.
 */

const fs = require('node:fs');
const path = require('node:path');
const { tokenizePhp } = require('./ast-php-lexer');

const GATETEST = 'GateTest check (not a published guideline)';
const G = {
  license: 'Plugin Guideline 1: plugins must be compatible with the GNU General Public License',
  obfuscation: 'Plugin Guideline 4: code must be (mostly) human readable',
  remote: 'Common Issues: calling files remotely',
  core: "Plugin Guideline 13: plugins must use WordPress' default libraries",
  loadFile: GATETEST,
  prefix: 'Common Issues: generic function/class/define/namespace/option names',
  input: 'Common Issues: input data must be sanitized, validated, and escaped on output',
  direct: 'Common Issues: allowing direct file access to plugin files',
  escape: "Common Issues: variables and options must be escaped when echo'd",
  stable: 'Common Issues: incorrect stable tag',
  readme: 'Common Issues: incomplete readme',
  tested: GATETEST,
  domain: 'Common Issues: internationalization, the text domain must equal the plugin slug',
};
const STORE_CALLS = new Set(['update_option', 'add_option', 'update_post_meta', 'add_post_meta', 'update_user_meta', 'add_user_meta', 'set_transient']);
const OPTION_CALLS = new Set(['update_option', 'add_option']);
const ENQUEUE = new Set(['wp_enqueue_script', 'wp_register_script', 'wp_enqueue_style', 'wp_register_style']);
const I18N = new Set(['__', '_e', 'esc_html__', 'esc_html_e', 'esc_attr__', 'esc_attr_e', '_x', '_n']);
const OBFUSCATORS = new Set(['gzinflate', 'gzuncompress', 'str_rot13', 'gzdecode']);
const GENERIC_NAMES = new Set(['config', 'data', 'options_page', 'general', 'custom', 'my_plugin', 'test', 'init', 'setup', 'save', 'load', 'run', 'main', 'admin', 'settings', 'options', 'plugin', 'scripts', 'styles', 'install', 'activate', 'render', 'display', 'process', 'handle', 'update']);
const CORE_OPTIONS = new Set(['blogname', 'blogdescription', 'siteurl', 'home', 'admin_email', 'template', 'stylesheet', 'active_plugins', 'users_can_register', 'default_role', 'timezone_string', 'gmt_offset', 'date_format', 'time_format', 'permalink_structure', 'show_on_front', 'page_on_front', 'page_for_posts', 'posts_per_page', 'blog_charset', 'widget_text', 'sidebars_widgets', 'upload_path', 'category_base', 'tag_base', 'comment_registration', 'default_comment_status', 'start_of_week', 'language', 'WPLANG', 'current_theme', 'stylesheet_root', 'template_root', 'theme_mods', 'moderation_keys', 'blog_public', 'db_version', 'initial_db_version', 'rewrite_rules', 'cron', 'uninstall_plugins', 'fresh_site', 'wp_user_roles']);
const LIBRARY_CDNS = /^(?:https?:)?\/\/(?:cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com|ajax\.googleapis\.com|code\.jquery\.com|(?:max|stack)path\.bootstrapcdn\.com|cdn\.datatables\.net|use\.fontawesome\.com|ajax\.aspnetcdn\.com)\//i;
const SCOPE_WORDS = new Set(['public', 'private', 'protected', 'static', 'abstract', 'final']);

const rec = (file, line, ruleId, message, guideline, fix) => ({ file, line, ruleId, severity: 'warning', blocking: false, source: 'wp-presubmit', message, guideline, remediation: fix });

/** Index of the ')' closing the call whose '(' is at `open`. */
function closeOf(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    if (tokens[i].value === '(' && tokens[i].type === 'punct') depth += 1;
    else if (tokens[i].value === ')' && tokens[i].type === 'punct') { depth -= 1; if (depth === 0) return i; }
  }
  return tokens.length - 1;
}

/** True when the whole argument is a request superglobal (optionally wp_unslash'd): $_POST['x'] or wp_unslash( $_POST['x'] ). */
function isRawRequest(arg) {
  let v = arg;
  if (v.length > 3 && v[0].type === 'ident' && /^(?:wp_unslash|stripslashes)$/i.test(v[0].value) && v[1].value === '(' && v[v.length - 1].value === ')') v = v.slice(2, -1);
  if (v.length < 4 || v[0].type !== 'var' || !/^\$_(?:POST|GET|REQUEST)$/.test(v[0].value) || v[1].value !== '[') return false;
  let depth = 0;
  for (let i = 1; i < v.length; i += 1) {
    if (v[i].value === '[') depth += 1; else if (v[i].value === ']') { depth -= 1; if (depth === 0 && i !== v.length - 1) return false; }
  }
  return depth === 0;
}

function callArgs(tokens, open) {
  const end = closeOf(tokens, open); const args = [[]]; let depth = 0;
  for (let i = open + 1; i < end; i += 1) {
    const t = tokens[i];
    if (t.type === 'punct' && '([{'.includes(t.value)) depth += 1;
    else if (t.type === 'punct' && ')]}'.includes(t.value)) depth -= 1;
    if (t.type === 'punct' && t.value === ',' && depth === 0) args.push([]); else args[args.length - 1].push(t);
  }
  return args;
}

function scanCode(file, content, ctx, out) {
  const tokens = tokenizePhp(content);
  let classDepth = 0; let pendingClass = false; let pendingFunc = false; let brace = 0; const classBraces = []; const funcBraces = [];
  const namespaced = tokens.some((x, k) => x.type === 'ident' && x.value.toLowerCase() === 'namespace' && tokens[k + 1] && tokens[k + 1].type === 'ident' && (k === 0 || [';', '}', '{'].includes(tokens[k - 1].value)));
  const isRemote = (s) => LIBRARY_CDNS.test(s) && /^(?:https?:)?\/\/[^/]+\/.+\.(?:js|css)(?:\?|$)/i.test(s);
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]; const low = t.type === 'ident' ? t.value.toLowerCase() : '';
    if (t.type === 'punct' && t.value === '{') { brace += 1; if (pendingClass) { classBraces.push(brace); classDepth += 1; pendingClass = false; } else if (pendingFunc) { funcBraces.push(brace); pendingFunc = false; } }
    else if (t.type === 'punct' && t.value === '}') { if (classBraces[classBraces.length - 1] === brace) { classBraces.pop(); classDepth -= 1; } if (funcBraces[funcBraces.length - 1] === brace) funcBraces.pop(); brace -= 1; }
    else if (t.type === 'punct' && t.value === ';') pendingFunc = false;
    if (low === 'class' || low === 'trait' || low === 'interface') { if (!(tokens[i - 1] && tokens[i - 1].value === '::')) pendingClass = true; continue; }
    const call = t.type === 'ident' && tokens[i + 1] && tokens[i + 1].value === '(' && !(tokens[i - 1] && ['function', '->', '::'].includes(tokens[i - 1].value));
    if (low === 'function') {
      const guarded = tokens.slice(Math.max(0, i - 8), i).some((x) => x.type === 'ident' && x.value.toLowerCase() === 'function_exists');
      const named = tokens[i + 1] && tokens[i + 1].type === 'ident' && tokens[i + 2] && tokens[i + 2].value === '(';
      if (named && classDepth === 0 && funcBraces.length === 0 && !pendingFunc && !namespaced && !guarded && !(tokens[i - 1] && SCOPE_WORDS.has(String(tokens[i - 1].value).toLowerCase()))) {
        const name = tokens[i + 1].value;
        if (GENERIC_NAMES.has(name.toLowerCase())) {
          out.push(rec(file, t.line, 'wp-presubmit:generic-name', `Function "${name}" has no unique plugin prefix`, G.prefix, 'Prefix every global function, class, constant and option with a unique 4+ character plugin prefix.'));
        }
      }
      pendingFunc = true;
    }
    if (!call) continue;
    if (low === 'eval') {
      const hostile = tokens.slice(i + 2, closeOf(tokens, i + 1)).some((x) => (x.type === 'var' && /^\$_(?:REQUEST|POST|GET|COOKIE)$/.test(x.value)) || (x.type === 'ident' && /^(?:base64_decode|str_rot13|gzinflate|gzuncompress)$/i.test(x.value)));
      if (hostile) out.push(rec(file, t.line, 'wp-presubmit:obfuscated-exec', 'eval() runs request data or an encoded payload as code', G.obfuscation, 'Remove eval(); ship readable code.'));
    }
    if (OBFUSCATORS.has(low)) {
      const inner = tokens.slice(i + 2, closeOf(tokens, i + 1)).some((x) => x.type === 'ident' && x.value.toLowerCase() === 'base64_decode');
      if (inner) out.push(rec(file, t.line, 'wp-presubmit:obfuscated-exec', `${t.value}(base64_decode(...)) decodes hidden code`, G.obfuscation, 'Ship the readable source instead of an encoded payload.'));
    }
    if (ENQUEUE.has(low)) {
      const args = callArgs(tokens, i + 1); const src = args[1] && args[1][0];
      if (src && src.type === 'string') {
        if (isRemote(src.value)) out.push(rec(file, t.line, 'wp-presubmit:remote-asset', `${t.value}() loads ${src.value} from a remote host`, G.remote, 'Bundle the file in the plugin and enqueue it with plugins_url().'));
        else if (/(?:^|\/)jquery(?:[.-][\w.-]*)?\.js$/i.test(src.value)) out.push(rec(file, t.line, 'wp-presubmit:bundled-core-library', `${t.value}() enqueues a bundled copy of jQuery (${src.value})`, G.core, "Enqueue the core handle instead: wp_enqueue_script( 'jquery' )."));
      }
    }
    if (OPTION_CALLS.has(low)) {
      const first = callArgs(tokens, i + 1)[0]; const nm = first && first.length === 1 && first[0].type === 'string' ? first[0].value : null;
      if (nm && !CORE_OPTIONS.has(nm) && GENERIC_NAMES.has(nm.toLowerCase())) out.push(rec(file, t.line, 'wp-presubmit:generic-name', `Option "${nm}" has no unique plugin prefix`, G.prefix, 'Prefix option names with a unique plugin prefix.'));
    }
    if (STORE_CALLS.has(low)) {
      const args = callArgs(tokens, i + 1); const value = args[low.includes('meta') ? 2 : 1] || [];
      const raw = isRawRequest(value);
      if (raw) out.push(rec(file, t.line, 'wp-presubmit:unsanitized-input', `${t.value}() stores request input without sanitising it`, G.input, 'Wrap the value: sanitize_text_field( wp_unslash( $_POST[...] ) ) or a type-specific sanitiser.'));
    }
    if (I18N.has(low) && ctx.textDomain) {
      const args = callArgs(tokens, i + 1); const dom = args[low === '_x' ? 2 : low === '_n' ? 3 : 1]; const d = dom && dom[0];
      if (d && d.type === 'string' && d.value !== ctx.textDomain && d.value !== 'default') out.push(rec(file, t.line, 'wp-presubmit:text-domain-mismatch', `${t.value}() uses text domain "${d.value}" but the header declares "${ctx.textDomain}"`, G.domain, 'Use the one text domain from the plugin header in every translation call.'));
    }
  }
  scanIncludes(file, tokens, out);
}

function scanIncludes(file, tokens, out) {
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident' || !['include', 'require', 'include_once', 'require_once'].includes(t.value.toLowerCase())) continue;
    for (let j = i + 1; j < tokens.length && tokens[j].value !== ';'; j += 1) {
      if (tokens[j].type === 'string' && /(?:^|\/)wp-(?:load|config|blog-header)\.php$/i.test(tokens[j].value)) {
        out.push(rec(file, t.line, 'wp-presubmit:wp-load-include', `${t.value} pulls in ${tokens[j].value} directly`, G.loadFile, 'Do not load WordPress core files from plugin code; use admin-ajax, admin-post or the REST API.'));
        break;
      }
    }
  }
}

function readmeField(text, label) {
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*==(?!=)/.test(raw) && !/^\s*===/.test(raw)) break;
    const m = new RegExp(`^\\s*${label}\\s*:\\s*(.*?)\\s*$`, 'i').exec(raw);
    if (m && m[1]) return m[1];
  }
  return null;
}

function checkReadme(readme, version, out) {
  if (!readme) { out.push(rec('readme.txt', 1, 'wp-presubmit:readme-missing', 'readme.txt is missing', G.readme, 'Add a readme.txt with Stable tag and Tested up to.')); return; }
  const stable = readmeField(readme.content, 'Stable tag');
  if (!stable) out.push(rec(readme.path, 1, 'wp-presubmit:stable-tag-mismatch', 'readme.txt has no Stable tag', G.stable, 'Declare "Stable tag:" equal to the plugin Version header.'));
  else if (version && stable.toLowerCase() !== 'trunk' && stable !== version) out.push(rec(readme.path, 1, 'wp-presubmit:stable-tag-mismatch', `Stable tag "${stable}" does not match plugin Version "${version}"`, G.stable, 'Make "Stable tag:" equal the plugin Version header.'));
  if (!readmeField(readme.content, 'Tested up to')) out.push(rec(readme.path, 1, 'wp-presubmit:tested-up-to-missing', 'readme.txt has no "Tested up to" header', G.tested, 'Add "Tested up to:" with the latest WordPress version you tested.'));
}

function headerValue(content, label) {
  for (const raw of content.slice(0, 8192).split(/\r?\n/)) {
    const c = raw.replace(/^\s*(?:\/\*+|\*+|\/\/|#)?\s*/, '');
    if (c.toLowerCase().startsWith(`${label.toLowerCase()}:`)) { const v = c.slice(label.length + 1).replace(/\*\/\s*$/, '').trim(); if (v) return v; }
  }
  return null;
}

/** Bundled jQuery files by name (bounded, symlink-safe). */
function findBundledJquery(root) {
  const hits = []; const stack = [''];
  let seen = 0;
  while (stack.length && seen < 5000) {
    const rel = stack.pop();
    let entries;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      seen += 1;
      if (e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.git') stack.push(r); }
      else if (/^jquery(?:[.-]\d[\w.-]*|\.min)?\.js$/i.test(e.name)) hits.push(r);
    }
  }
  return hits.sort();
}

/** Third-party code shipped under a vendor directory is not the plugin author's own naming or text domain. */
const isVendored = (rel) => rel.split('/').slice(0, -1).some((seg) => /^(?:vendor|vendor_prefixed|jetpack_vendor|node_modules|third[-_]party)$/i.test(seg));

function presubmitFindings({ root, slug, phpFiles, manifestFiles, version, mainFile }) {
  const out = []; const main = phpFiles.find((f) => f.path === mainFile);
  const textDomain = main ? headerValue(main.content, 'Text Domain') : null;
  if (main && slug && textDomain && textDomain !== slug) out.push(rec(main.path, 1, 'wp-presubmit:text-domain-mismatch', `Text Domain "${textDomain}" does not match the plugin slug "${slug}"`, G.domain, `Set "Text Domain: ${slug}".`));
  for (const f of phpFiles.filter((x) => !isVendored(x.path))) scanCode(f.path, f.content, { textDomain }, out);
  checkReadme(manifestFiles.find((f) => f.path.toLowerCase() === 'readme.txt'), version, out);
  for (const rel of findBundledJquery(root)) out.push(rec(rel, 1, 'wp-presubmit:bundled-core-library', `Plugin bundles its own jQuery (${rel})`, G.core, "Remove it and depend on the core handle: wp_enqueue_script( 'jquery' )."));
  return out;
}

module.exports = { presubmitFindings, GUIDELINES: G };
