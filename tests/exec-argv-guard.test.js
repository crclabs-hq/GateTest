// No value is ever interpolated into a shell string.
//
// The engine scans repositories it did not write. A file named
// `a"; touch pwned; ".js` or a git ref named `main$(touch x)` is a legal name,
// and `execSync(`git ls-files "${file}"`)` hands it to a shell. Every such
// site is now an argv (`execFileSync` / `this._execFile`); this test is the
// tripwire that keeps the next one from being written.
//
// What it flags, in src/ and bin/ (one walk, node_modules skipped):
//   - execSync( / exec( / _exec( / safeExec( / trySh( / sh( whose FIRST argument
//     is a template literal containing `${`, or a string concatenation;
//   - the same call whose first argument is a variable that was assigned such
//     a template (`const cmd = `git ... ${x}``).
// A command the project itself configures (a test script read from
// package.json) is a plain variable and needs no entry. There is no allowlist.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { stripStringsAndComments } = require('../src/core/source-strip');

const ROOT = path.join(__dirname, '..');
const SOURCE_EXT = /\.(?:js|cjs|mjs)$/;

// Callee names that take a SHELL STRING. Method calls other than `this._exec`
// and `child_process.exec*` are excluded so `regex.exec(text)` never matches.
const SHELL_CALL_RE = new RegExp(
  '(?:(?<![.\\w$])(?:execSync|exec|execAsync|safeExec|trySh|sh)'
  + '|(?<![\\w$])_exec'
  + '|\\b(?:cp|child_process|childProcess)\\.exec(?:Sync)?)\\s*\\(',
  'g',
);

/**
 * Scan the template literal that opens at `src[start]` (a backtick). Returns
 * { end, hasHole } where `end` is the index just past the closing backtick.
 * Holes may contain braces and nested templates.
 */
function scanTemplate(src, start) {
  let i = start + 1;
  let hasHole = false;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') return { end: i + 1, hasHole };
    if (c === '$' && src[i + 1] === '{') {
      hasHole = true;
      i += 2;
      let depth = 1;
      while (i < src.length && depth > 0) {
        if (src[i] === '`') { i = scanTemplate(src, i).end; continue; }
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}') depth -= 1;
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return { end: src.length, hasHole };
}

/**
 * Names bound, in one statement, to an expression holding a template literal
 * with a `${` hole: `const cmd = `...${x}``, `{ cmd: `...${x}` }` and the
 * ternary `const probe = win ? `where ${b}` : `command -v ${b}``.
 */
function templatedNames(raw, masked) {
  const names = new Set();
  const holeIn = (from, end) => {
    for (let i = from; i < end; i += 1) {
      if (masked[i] !== '`') continue; // only a real backtick: not a comment or a string
      const tpl = scanTemplate(raw, i);
      if (tpl.hasHole) return true;
      i = tpl.end - 1;
    }
    return false;
  };
  const assign = /([A-Za-z_$][\w$]*)\s*=(?![=>])/g; // a statement: look to its `;`
  const prop = /([A-Za-z_$][\w$]*)\s*:\s*(?=`)/g;   // a property: only its own value
  let m;
  while ((m = assign.exec(masked)) !== null) {
    const from = m.index + m[0].length;
    const semi = masked.indexOf(';', from);
    if (holeIn(from, Math.min(semi === -1 ? masked.length : semi, from + 400))) names.add(m[1]);
  }
  while ((m = prop.exec(masked)) !== null) {
    const from = m.index + m[0].length;
    if (scanTemplate(raw, from).hasHole) names.add(m[1]);
  }
  return names;
}

/** Is the first argument starting at `src[i]` an interpolated/concatenated string? */
function firstArgIsInterpolated(raw, i, names) {
  while (/\s/.test(raw[i] || '')) i += 1;
  const c = raw[i];
  if (c === '`') return scanTemplate(raw, i).hasHole;
  if (c === '\'' || c === '"') {
    let j = i + 1;
    while (j < raw.length && raw[j] !== c) j += raw[j] === '\\' ? 2 : 1;
    let k = j + 1;
    while (/\s/.test(raw[k] || '')) k += 1;
    return raw[k] === '+';
  }
  const id = /^[A-Za-z_$][\w$]*/.exec(raw.slice(i, i + 80));
  if (!id) return false;
  let k = i + id[0].length;
  while (/\s/.test(raw[k] || '')) k += 1;
  return (raw[k] === ',' || raw[k] === ')') && names.has(id[0]);
}

/** Every shell-string call in `raw` that interpolates a value. */
function findShellInterpolations(raw) {
  const masked = stripStringsAndComments(raw);
  const names = templatedNames(raw, masked);
  const hits = [];
  SHELL_CALL_RE.lastIndex = 0;
  let m;
  while ((m = SHELL_CALL_RE.exec(masked)) !== null) {
    const argStart = m.index + m[0].length;
    if (firstArgIsInterpolated(raw, argStart, names)) {
      hits.push({ line: raw.slice(0, m.index).split('\n').length, text: m[0] });
    }
  }
  return hits;
}

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (SOURCE_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

test('no src/ or bin/ file passes an interpolated string to a shell', () => {
  const files = [...walk(path.join(ROOT, 'src'), []), ...walk(path.join(ROOT, 'bin'), [])];
  assert.ok(files.length > 100, `the walk must see the engine (saw ${files.length} files)`);
  const offenders = [];
  for (const file of files) {
    for (const hit of findShellInterpolations(fs.readFileSync(file, 'utf8'))) {
      offenders.push(`${path.relative(ROOT, file)}:${hit.line}  ${hit.text}`);
    }
  }
  assert.deepStrictEqual(
    offenders,
    [],
    'a value interpolated into a shell string runs as shell syntax when it holds `"`, `$(` or a backtick; '
      + 'use this._execFile(file, args) / execFileSync(file, args):\n  ' + offenders.join('\n  '),
  );
});

// ── option injection: a revision range built from data ────────────────────────
// An argv stops a shell; it does not stop git reading `--output=/x` as a flag.
// A template that builds a revision (`${a}..HEAD`, `${a}...${b}`, `${a}^{commit}`)
// must interpolate either a value the code produced (a name containing
// mergeBase / sha / range) or one that the same file passed through
// isSafeRevision (src/core/diff-base.js). A heuristic on the template SHAPE only:
// a bare ref used as a whole argv element is not visible to it.
const REV_TEMPLATE_RE = /`[^`\n]*(?:\$\{[^}]+\}\.{2,3}(?:HEAD|\$\{[^}]+\})|HEAD\.{2,3}\$\{[^}]+\}|\$\{[^}]+\}\^\{commit\})[^`\n]*`/g;
const PRODUCED_NAME_RE = /(?:mergeBase|sha|range)$/i;

function findUnvettedRevisions(raw) {
  const masked = stripStringsAndComments(raw);
  const hits = [];
  REV_TEMPLATE_RE.lastIndex = 0;
  let m;
  while ((m = REV_TEMPLATE_RE.exec(raw)) !== null) {
    if (masked[m.index] !== '`') continue; // inside a comment or a string
    for (const hole of m[0].matchAll(/\$\{([^}]+)\}/g)) {
      const expr = hole[1].trim();
      if (PRODUCED_NAME_RE.test(expr)) continue;
      const vetted = new RegExp(`isSafeRevision\\(\\s*(?:String\\()?\\s*${expr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
      if (!vetted.test(raw)) hits.push({ line: raw.slice(0, m.index).split('\n').length, text: `\${${expr}}` });
    }
  }
  return hits;
}

test('every revision range built in src/ or bin/ interpolates a produced value or one vetted by isSafeRevision', () => {
  const files = [...walk(path.join(ROOT, 'src'), []), ...walk(path.join(ROOT, 'bin'), [])];
  const offenders = [];
  for (const file of files) {
    for (const hit of findUnvettedRevisions(fs.readFileSync(file, 'utf8'))) {
      offenders.push(`${path.relative(ROOT, file)}:${hit.line}  ${hit.text}`);
    }
  }
  assert.deepStrictEqual(
    offenders,
    [],
    'a ref from data (config, a flag, a live site) that starts with `-` is read by git as an option (`--output=/x` writes a file); '
      + 'guard it with isSafeRevision(ref) from src/core/diff-base.js:\n  ' + offenders.join('\n  '),
  );
});

test('control (fires): an unvetted ref in a range or ^{commit} template is flagged', () => {
  assert.strictEqual(findUnvettedRevisions('git(["log", `${base}..HEAD`]);').length, 1);
  assert.strictEqual(findUnvettedRevisions('git(["diff", `${against}...HEAD`]);').length, 1);
  assert.strictEqual(findUnvettedRevisions('git(["rev-list", `${a}..${b}`]);').length, 2);
  assert.strictEqual(findUnvettedRevisions('git(["cat-file", `${live}^{commit}`]);').length, 1);
});

test('control (quiet): produced names, vetted refs, comments and non-revision templates are not flagged', () => {
  assert.strictEqual(findUnvettedRevisions('git(["log", `${base.mergeBase}..HEAD`]);').length, 0, 'a merge-base sha is produced by git');
  assert.strictEqual(findUnvettedRevisions('if (!isSafeRevision(base)) return;\ngit(["log", `${base}..HEAD`]);').length, 0);
  assert.strictEqual(findUnvettedRevisions('if (!isSafeRevision(String(live))) return;\ngit(["cat-file", `${live}^{commit}`]);').length, 0);
  assert.strictEqual(findUnvettedRevisions('// git(["log", `${base}..HEAD`]);').length, 0);
  assert.strictEqual(findUnvettedRevisions('const msg = `loading ${name}...`; const r = `${n}..`;').length, 0, 'an ellipsis is not a range');
});

// ── control pair: the detector itself, on in-memory snippets ──────────────────

test('control (fires): a template with a hole, a concatenation and a templated variable are flagged', () => {
  assert.strictEqual(findShellInterpolations('execSync(`git ls-files "${file}"`)').length, 1);
  assert.strictEqual(findShellInterpolations('this._exec(`git log ${range} -- "${f}"`, { cwd })').length, 1);
  assert.strictEqual(findShellInterpolations('const { execSync } = require("child_process");\nexecSync("git show " + ref);').length, 1);
  assert.strictEqual(findShellInterpolations('const cmd = `node --test ${p}`;\nexecSync(cmd, {});').length, 1);
  assert.strictEqual(findShellInterpolations('sh(\n  `git checkout ${branch}`)').length, 1);
  assert.strictEqual(findShellInterpolations('const probe = win ? `where ${bin}` : `command -v ${bin}`;\nexecSync(probe, { shell: true });').length, 1, 'a ternary of templates');
  assert.strictEqual(findShellInterpolations('const c = { cmd: `git log ${r}` };\nexecSync(cmd);').length, 1, 'a templated property');
  assert.strictEqual(findShellInterpolations('child_process.exec(`rm ${nested(`${a}`)}`)').length, 1);
  assert.strictEqual(findShellInterpolations('await open({ runGh: (base, head, title, body) => sh(`gh pr create --base ${JSON.stringify(base)} --body ${JSON.stringify(body)}`) });').length, 1, 'a shell string behind JSON.stringify inside an arrow callback');
});

test('control (quiet): argv calls, fixed strings, regex .exec and comments are not flagged', () => {
  assert.strictEqual(findShellInterpolations('execFileSync("git", ["ls-files", "--", file])').length, 0);
  assert.strictEqual(findShellInterpolations('this._execFile("git", ["log", `${a}..${b}`, "--", file])').length, 0);
  assert.strictEqual(findShellInterpolations('this._exec("git rev-parse HEAD", { cwd })').length, 0);
  assert.strictEqual(findShellInterpolations('execSync(`git status`)').length, 0, 'a template with no hole is a fixed string');
  assert.strictEqual(findShellInterpolations('const m = re.exec(`${line}`);').length, 0, 'regex exec is not a shell');
  assert.strictEqual(findShellInterpolations('// execSync(`git ${x}`)\nconst s = "execSync(`git ${x}`)";').length, 0);
  assert.strictEqual(findShellInterpolations('const command = pkg.scripts.test;\nthis._exec(command, { cwd });').length, 0, 'a configured command is a plain variable');
  assert.strictEqual(findShellInterpolations('await open({ runGh: (base, head, title, body) => sh("gh", ["pr", "create", "--base", base, "--head", head, "--title", title, "--body", body]) });').length, 0, 'the same callback as an argv');
});
