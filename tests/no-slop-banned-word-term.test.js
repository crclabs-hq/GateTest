'use strict';
/**
 * noSlop:banned-line - a marker word that is the SUBJECT of the code is quiet,
 * a marker word that IS an unfinished marker still fires (Doctrine 3: every
 * quiet line has a firing twin). The TERM lines are real lines measured on six
 * open PRs the added-line gate turned red on (2026-11-23); the STUB lines are
 * the nearest real defect each exemption could hide.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const NoSlopModule = require('../src/modules/no-slop');
const { GateTestConfig } = require('../src/core/config');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();

/** Banned-line findings for one added file `rel` holding `text` (committed on top of a base commit). */
async function added(rel, text) {
  const root = makeTempDir('gt-noslop-term-');
  git(root, 'init', '-q', '-b', 'trunk');
  fs.writeFileSync(path.join(root, 'seed.txt'), 'seed\n');
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'base'); git(root, 'tag', 'base');
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'change');
  const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  const cfg = Object.assign(new GateTestConfig(root), { _runnerOptions: { against: 'base' } });
  await new NoSlopModule().run(result, cfg);
  return result.checks.filter((c) => c.name.startsWith('noSlop:banned-line:') && c.file === rel);
}
const quiet = async (rel, text) => assert.deepStrictEqual((await added(rel, text)).map((c) => `${c.line}: ${c.message}`), [], `quiet for ${JSON.stringify(text)}`);
const fires = async (rel, text) => assert.ok((await added(rel, text)).length >= 1, `fires for ${JSON.stringify(text)}`);
const doc = (...lines) => `/**\n${lines.map((l) => ` * ${l}`).join('\n')}\n */\nexport const x = 1;\n`;

// The real lines (source file, then the line as written).
const TERMS = [
  ['src/core/message-vocabulary.js', doc('An interpolation placeholder is a slot for text, not text: `{name}`, `%s`, `{0}`.')],
  ['src/core/message-vocabulary.js', 'const PLACEHOLDER = /^(?:\\$?\\{([A-Za-z]{1,24})\\}|%[sd]|\\{\\d{1,2}\\})$/;\n'],
  ['src/core/message-vocabulary.js', 'export const f = (trailing) => {\n  const ph = PLACEHOLDER.exec(trailing);\n  return ph;\n};\n'],
  ['src/modules/secrets.js', doc('lone symbol, an interpolation placeholder (`{name}`, `%s`), a file extension from a short')],
  ['lib/prompt-injection-guard.js', doc("neutralised span becomes a placeholder carrying the block's nonce and an", 'a placeholder is missing, duplicated, altered or unknown. A file is never')],
  ['website/app/lib/credential-formats.js', doc('Placeholders are recognised only in a recognised placeholder FORM: the whole', 'body is mask characters, or placeholder words, or an exact published', 'example. A placeholder word merely occurring inside a random body is not one.')],
  ['website/app/lib/credential-formats.js', "const WORDS = new Set([\n  'dummy', 'fake', 'sample', 'token', 'secret', 'goes', 'api', 'test', 'id', 'value', 'xxx']);\n"],
  ['website/app/lib/credential-formats.js', doc('True only when the WHOLE body is a placeholder: masks, placeholder words, or a published example.')],
  ['website/app/lib/fix-path-screening.js', "export const RULE = '- NEVER introduce: console.error in library code, debugger statements, TODO/FIXME/HACK/XXX comments, eval() or Function() calls, var declarations';\n"],
  ['website/app/lib/fix-path-screening.js', "const PLACEHOLDER = '\\u27e6gt:';\n"],
  ['website/app/badge/page.tsx', 'export const A = () => {\n  const placeholder = "owner/repo";\n  return <input placeholder={placeholder} />;\n};\n'],
  ['src/modules/auth-bypass.js', "export const WORDS = ''\n + 'okay fine sure ok yes nah because reason reasons given sorry todo tbd fixme xxx none nothing whatever stuff things thing '\n + 'x';\n"],
];
const EXTRA_TERMS = [
  ['src/a.js', "export const mask = 'sk-xxx...xxx';\n"],
  ['src/b.js', "export const fmt = 'xxx-xxxx';\nexport const a = ['dummy', 'tbd', 'xxx'];\n"],
  ['src/c.js', '// the screen rejects TODO, FIXME, HACK and XXX markers\nexport const a = 1;\n'],
  ['src/d.js', 'export const isPlaceholder = (v) => /^(?:x+|placeholder)$/i.test(v);\n'],
  ['src/e.js', 'export const same = (v) => v === "placeholder";\n'],
  ['src/f.js', 'export const o = { placeholder: "Search" };\n'],
  ['src/g.js', 'export const msg = "a placeholder is missing, duplicated or altered";\n'],
  ['src/h.js', '// A placeholder detector: a body of mask characters is not a secret.\nexport const a = 1;\n'],
];

// The stub forms: every one must keep firing.
const STUBS = [
  ['src/s01.js', '// TODO: wire this\n'],
  ['src/s02.js', '// todo wire this\n'],
  ['src/s03.js', '// FIXME later\n'],
  ['src/s04.js', '// HACK: bypasses the check\n'],
  ['src/s05.js', '// XXX revisit\n'],
  ['src/s06.js', '// Todo: mixed case\n'],
  ['src/s07.js', '// fIxMe mixed case\n'],
  ['src/s08.js', '/* TODO: block comment */\nexport const a = 1;\n'],
  ['src/s09.js', '/**\n * TODO fix the cache key\n */\nexport const a = 1;\n'],
  ['src/s10.jsx', 'export const A = () => <div>{/* TODO: real layout */}</div>;\n'],
  ['src/s11.html', '<!-- TODO: real copy -->\n'],
  ['src/s12.js', '// TODO/FIXME: finish this\n'],
  ['src/s13.js', 'throw new Error("TODO: implement");\n'],
  ['src/s14.js', 'export const m = "FIXME later";\n'],
  ['src/s15.js', 'export const apiKey = "xxx";\n'],
  ['src/s16.js', 'export const h = { Authorization: "xxx" };\n'],
  ['src/s17.js', 'connect("xxx");\n'],
  ['src/s18.js', 'export function f() {\n  return "placeholder";\n}\n'],
  ['src/s19.js', 'export function f(label = "placeholder") { return label; }\n'],
  ['src/s20.js', 'export const label = "PLACEHOLDER";\n'],
  ['src/s21.js', 'export const t = cond || "placeholder";\n'],
  ['src/s22.js', 'export const t = () => "<placeholder>";\n'],
  ['src/s23.js', 'export const t = "placeholder text";\n'],
  ['src/s24.js', '// placeholder implementation\n'],
  ['src/s25.js', '// placeholder until the API lands\n'],
  ['src/s26.js', '// placeholder for now\n'],
  ['src/s27.js', '// this is a placeholder\n'],
  ['src/s28.js', '// temporary placeholder\n'],
  ['src/s29.js', '// replace this placeholder with the real copy\n'],
  ['src/s30.js', '// placeholder\n'],
  ['src/s31.jsx', 'export const A = () => <p>placeholder</p>;\n'],
  ['src/s32.js', 'export const body = "Lorem ipsum dolor sit amet";\n'],
  ['src/s33.js', "// kind: 'placeholder'\n"],
  ['src/s34.js', '// TODO, FIXME: finish this\n'],
  ['src/r00.js', '// XXX TODO HACK'+'\n'],
  ['src/r01.js', '// TODO TODO TODO fix'+'\n'],
  ['src/r02.js', '// TODO fix; FIXME later; HACK around'+'\n'],
  ['src/r03.js', '// HACK: TODO fix XXX'+'\n'],
  ['src/r04.js', '// TODO: remove the XXX and HACK'+'\n'],
  ['src/r05.js', '// quick hack, TODO later'+'\n'],
  ['src/r06.js', '// TODO, TODO, TODO'+'\n'],
  ['src/q00.js', 'const a = "Not done yet: TODO";'+'\n'],
  ['src/q01.js', 'log("Error: TODO");'+'\n'],
  ['src/q02.js', 'const a = "see TODO";'+'\n'],
  ['src/q03.js', 'const a = "Coming soon (TODO)";'+'\n'],
  ['src/q04.js', 'const a = "  TODO: x";'+'\n'],
  ['src/q05.js', 'const a = ">>> FIXME";'+'\n'],
  ['src/q06.js', 'const a = "Fix me TODO";'+'\n'],
  ['src/q07.js', 'const re = /a/; const s = "see TODO";'+'\n'],
  ['src/q08.js', 'foo("a", "TODO");'+'\n'],
  ['src/q09.js', 'foo("a", "b", "TODO");'+'\n'],
  ['src/q10.js', "const a = ['TODO', 'FIXME'];"+'\n'],
  ['src/q11.js', 'const a = "Temporary hack, FIXME";'+'\n'],
  ['src/q12.js', 'const a = "temporary hack for now please";'+'\n'],
  ['src/q13.js', 'const a = "a/TODO/b";'+'\n'],
  ['src/q14.js', '// stand-in placeholder'+'\n'],
  ['src/q15.js', '// handler placeholder'+'\n'],
  ['src/q16.js', '// Using placeholder copy'+'\n'],
  ['src/q17.js', '// using placeholder data'+'\n'],
  ['src/q18.js', '// real copy goes here (placeholder)'+'\n'],
  ['src/q19.js', '// a placeholder'+'\n'],
  ['src/q20.js', '// Return placeholder'+'\n'],
  ['src/q21.js', '// Use X as a placeholder (not actually used for links)'+'\n'],
  ['src/q22.js', '// Mock stats data for placeholder'+'\n'],
  ['src/q23.js', '/* placeholder values, replace before launch */'+'\n'],
  ['src/q24.js', 'const a = "This is placeholder text";'+'\n'],
  ['src/q25.js', 'const a = "some placeholder copy here";'+'\n'],
  ['src/q26.js', 'const u = "/placeholder.png";'+'\n'],
  ['src/q27.js', 'const o = { src: "/images/placeholder.svg" };'+'\n'],
  ['src/q28.js', 'const u = "https://via.placeholder.com/150";'+'\n'],
  ['src/q29.jsx', 'const x = <Image alt="placeholder" src="a.png" />;'+'\n'],
  ['src/q30.js', 'const o = { title: "Placeholder" };'+'\n'],
  ['src/q31.js', 'export const t = "placeholder";'+'\n'],
];

const MORE_TERMS = [
  ['src/m01.js', '// the screen bans TODO/FIXME/HACK/XXX comments\nexport const a = 1;\n'],
  ['src/m02.js', '// TODO, FIXME, HACK and XXX are banned\nexport const a = 1;\n'],
  ['src/m03.js', 'export const re = "TODO|FIXME|XXX";\n'],
  ['src/m04.js', "export const a = ['dummy', 'tbd', 'xxx'];\nexport const b = new Set(['a', 'b', 'TODO']);\n"],
  ['src/m05.js', "export const mask = 'sk-xxx\u2026';\nexport const m2 = \"xxx-xxxx\";\n"],
  ['src/m06.js', 'export const re = "/TODO/";\n'],
  ['src/m07.js', '// the placeholder is shown until load\nexport const a = 1;\n'],
  ['src/m08.js', 'export const a = (v) => v.kind === "placeholder";\n'],
  ['src/m09.css.js', 'export const c = "data-[placeholder]:text-muted-foreground placeholder:text-sm";\n'],
  ['src/m10.jsx', 'export const A = () => <input placeholder="placeholder" />;\nexport const o = { placeholder: "placeholder" };\n'],
  ['src/m11.js', "export const a = ['x', 'y', 'z',\n  'dummy', 'tbd', 'xxx']);\n"],
];

describe('noSlop:banned-line - the word as the subject of the code is quiet', () => {
  TERMS.concat(EXTRA_TERMS, MORE_TERMS).forEach(([rel, text], i) => it(`term ${i + 1}: ${rel}`, async () => quiet(rel, text)));
});

describe('noSlop:banned-line - the stub forms still fire (the control pair)', () => {
  STUBS.forEach(([rel, text]) => it(`stub ${rel}: ${text.split('\n').find((l) => l.trim()).trim().slice(0, 50)}`, async () => fires(rel, text)));
  it('a marker word in a deliberate case is silenced by the marker comment, unchanged', async () => {
    await quiet('src/a.js', '// no-slop-ok: the word is the subject of this fixture\n// TODO: x\n');
  });
  it('there are at least 25 stub shapes', () => assert.ok(STUBS.length >= 25));
});

// Comment forms: every realistic stub comment fires (the second review's list); the UI / input / interpolation prose beside it stays quiet.
const COMMENT_STUBS = [
 [
  "js",
  "// Currently a placeholder"
 ],
 [
  "js",
  "// Currently just a placeholder"
 ],
 [
  "js",
  "// This is currently a placeholder"
 ],
 [
  "js",
  "// Just a placeholder for now"
 ],
 [
  "js",
  "// A placeholder until we have real content"
 ],
 [
  "js",
  "// replace the placeholder with the real logo"
 ],
 [
  "js",
  "// swap in the real image, this is a placeholder"
 ],
 [
  "js",
  "// we use a placeholder here"
 ],
 [
  "js",
  "// uses a placeholder"
 ],
 [
  "js",
  "// build a real one later, placeholder"
 ],
 [
  "js",
  "// placeholder image"
 ],
 [
  "js",
  "// real hero goes here, placeholder"
 ],
 [
  "js",
  "// temporary placeholder"
 ],
 [
  "js",
  "// placeholder (will be replaced)"
 ],
 [
  "js",
  "// Placeholder; remove before release"
 ],
 [
  "js",
  "// remove placeholder before launch"
 ],
 [
  "js",
  "// placeholder card"
 ],
 [
  "js",
  "// placeholder avatar"
 ],
 [
  "js",
  "// placeholder title"
 ],
 [
  "js",
  "// placeholder logo"
 ],
 [
  "js",
  "// placeholder numbers"
 ],
 [
  "js",
  "// placeholder pricing"
 ],
 [
  "js",
  "// placeholder values until backend is ready"
 ],
 [
  "js",
  "// hardcoded placeholder values"
 ],
 [
  "js",
  "// hardcoded for now (placeholder)"
 ],
 [
  "js",
  "// not wired up yet - placeholder"
 ],
 [
  "js",
  "// this page is a placeholder"
 ],
 [
  "js",
  "// This page is only a placeholder"
 ],
 [
  "js",
  "// This section is a placeholder"
 ],
 [
  "js",
  "// This function is a placeholder"
 ],
 [
  "js",
  "// The handler below is a placeholder"
 ],
 [
  "js",
  "// The endpoint is a placeholder"
 ],
 [
  "js",
  "// Dashboard is a placeholder"
 ],
 [
  "js",
  "// currently returns a placeholder"
 ],
 [
  "js",
  "// returns a placeholder object"
 ],
 [
  "js",
  "// a quick placeholder"
 ],
 [
  "js",
  "// quick placeholder"
 ],
 [
  "js",
  "// bare placeholder"
 ],
 [
  "js",
  "// empty placeholder"
 ],
 [
  "js",
  "// skeleton placeholder"
 ],
 [
  "js",
  "// a placeholder to be filled in later"
 ],
 [
  "js",
  "// fill in the placeholder"
 ],
 [
  "js",
  "// fill this placeholder in"
 ],
 [
  "js",
  "// placeholder for the future feature"
 ],
 [
  "js",
  "// placeholder for the real thing"
 ],
 [
  "js",
  "// is just placeholder"
 ],
 [
  "js",
  "// only placeholder"
 ],
 [
  "js",
  "// just placeholder"
 ],
 [
  "js",
  "/* This is a placeholder */"
 ],
 [
  "js",
  "/* Placeholder page. */"
 ],
 [
  "js",
  "x(); // placeholder"
 ],
 [
  "js",
  "x(); // a placeholder"
 ],
 [
  "js",
  "return null; // placeholder"
 ],
 [
  "js",
  "return {}; // placeholder"
 ],
 [
  "js",
  "export default () => null; // placeholder"
 ],
 [
  "js",
  "<div>{/* placeholder */}</div>"
 ],
 [
  "js",
  "<div>{/* just a placeholder */}</div>"
 ],
 [
  "html",
  "<!-- placeholder -->"
 ],
 [
  "html",
  "<!-- this is a placeholder -->"
 ],
 [
  "html",
  "<!-- still a placeholder -->"
 ],
 [
  "js",
  "// placeholder until the API exists"
 ],
 [
  "js",
  "// TEMP: placeholder"
 ],
 [
  "js",
  "// this component is just a placeholder"
 ],
 [
  "js",
  "// leave as placeholder"
 ],
 [
  "js",
  "// still a placeholder, wire it up"
 ],
 [
  "js",
  "// placeholder!!!"
 ],
 [
  "js",
  "// Placeholder."
 ],
 [
  "js",
  "/* placeholder */"
 ],
 [
  "js",
  "// needs real data, placeholder for the demo"
 ],
 [
  "js",
  "// hard-coded placeholder"
 ],
 [
  "js",
  "// placeholder \u2014 do not ship"
 ],
 [
  "js",
  "// FIXME placeholder"
 ],
 [
  "js",
  "// nothing here yet (placeholder route)"
 ],
 [
  "js",
  "// this is only a placeholder route"
 ],
 [
  "js",
  "// default placeholder export"
 ],
 [
  "js",
  "// TBD placeholder"
 ],
 [
  "js",
  "// stubbed with a placeholder"
 ],
 [
  "js",
  "// placeholder result"
 ],
 [
  "js",
  "// placeholder component"
 ],
 [
  "js",
  "// placeholder function"
 ],
 [
  "js",
  "// placeholder test"
 ],
 [
  "js",
  "// placeholder so the build passes"
 ],
 [
  "js",
  "// wire this placeholder up"
 ],
 [
  "js",
  "// still just a placeholder"
 ],
 [
  "js",
  "// remove this placeholder"
 ],
 [
  "js",
  "// the page is a placeholder"
 ],
 [
  "js",
  "// not real, placeholder"
 ],
 [
  "js",
  "// placeholder route"
 ],
 [
  "js",
  "// placeholder view"
 ],
 [
  "js",
  "// placeholder button"
 ],
 [
  "js",
  "// placeholder endpoint"
 ],
 [
  "js",
  "// placeholder id"
 ],
 [
  "js",
  "// placeholder token"
 ],
 [
  "js",
  "// placeholder URL"
 ],
 [
  "js",
  "// placeholder - replace later"
 ],
 [
  "js",
  "// is a placeholder for the feature"
 ],
 [
  "js",
  "// ship placeholder"
 ],
 [
  "js",
  "// aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa placeholder for now"
 ]
];
const COMMENT_TERMS = [
 [
  "js",
  "// An interpolation placeholder is a slot for text, not text: `{name}`, `%s`.\nexport const a = 1;\n"
 ],
 [
  "js",
  "// the placeholder is shown until load\nexport const a = 1;\n"
 ],
 [
  "js",
  "// the placeholder attribute is not announced\nexport const a = 1;\n"
 ],
 [
  "js",
  "// neutralised span becomes a placeholder carrying the block's nonce and an\nexport const a = 1;\n"
 ],
 [
  "js",
  "// a placeholder is missing, duplicated, altered or unknown. A file is never\nexport const a = 1;\n"
 ],
 [
  "js",
  "// Placeholders are recognised only in a recognised placeholder FORM: the whole\nexport const a = 1;\n"
 ],
 [
  "js",
  "// True only when the WHOLE body is a placeholder: masks, placeholder words, or a published example.\nexport const a = 1;\n"
 ],
 [
  "js",
  "// Unset renders the placeholder rather than \"Prefer not to say\" - an\nexport const a = 1;\n"
 ],
 [
  "js",
  "/** Shows an upload placeholder after the block at `position`. */\nexport const a = 1;\n"
 ],
 [
  "js",
  "/** Replaces the placeholder with `markdown`, as blocks after its block. */\nexport const a = 1;\n"
 ],
 [
  "js",
  "// card remounted by a reorder would hide its placeholder.\nexport const a = 1;\n"
 ],
 [
  "js",
  "// Without it the generic placeholder shows.\nexport const a = 1;\n"
 ],
 [
  "jsx",
  "export const A = () => <div>{/* Stats Chart Placeholder */}</div>;\n"
 ],
 [
  "js",
  "// the in-grid ghost renders only a faint dashed placeholder at the snapped\nexport const a = 1;\n"
 ],
 [
  "js",
  "// Calculate placeholder height from metadata aspect ratio\nexport const a = 1;\n"
 ],
 [
  "js",
  "// Render a placeholder div with correct dimensions to preserve scroll height\nexport const a = 1;\n"
 ],
 [
  "js",
  "// Reset the template recipient to the anonymous \"Viewer\" placeholder by its id\nexport const a = 1;\n"
 ],
 [
  "js",
  "// they become SQL placeholder names and must not be client-controlled.\nexport const a = 1;\n"
 ],
 [
  "js",
  "// is shown as the placeholder - inline where it lands,\nexport const a = 1;\n"
 ],
 [
  "js",
  " * @generated from field: string placeholder = 1;\nexport const a = 1;\n"
 ]
];

describe('noSlop:banned-line - placeholder in comments fires unless the comment names the UI concept', () => {
  COMMENT_STUBS.forEach(([ext, text], i) => it(`stub ${i + 1}: ${text.trim().slice(0, 60)}`, async () => fires(`src/c${String(i).padStart(3, '0')}.${ext}`, `${text}\n`)));
  COMMENT_TERMS.forEach(([ext, text], i) => it(`term ${i + 1}: ${text.trim().split('\n')[0].slice(0, 60)}`, async () => quiet(`src/t${String(i).padStart(3, '0')}.${ext}`, text)));
  it('has at least 15 quiet twins', () => assert.ok(COMMENT_TERMS.length >= 15));
});

describe('noSlop:banned-line - one line map, the same answer as literalKindAt', () => {
  it('agrees on every column of generated lines', () => {
    const { literalKindAt } = require('../src/core/source-strip');
    const { makeKindAt } = require('../src/modules/no-slop-banned-words');
    const { maskSource } = require('../src/core/source-strip');
    const pool = ['"', "'", '`', '/', '*', ' ', 'a', 'x', '//', '/*', '*/', '\n', '{', '}', '${'];
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let t = 0; t < 120; t += 1) {
      let text = '';
      for (let k = 0; k < 24; k += 1) text += pool[rnd(pool.length)];
      const raw = text.split('\n');
      const masked = maskSource ? raw.map((l) => l.replace(/["'`\/*]/g, (c, i) => (i % 3 ? c : '#'))) : raw;
      for (let i = 0; i < raw.length; i += 1) {
        const kind = makeKindAt(raw, masked, i);
        for (let c = 0; c < raw[i].length; c += 1) assert.strictEqual(kind(c), literalKindAt(raw, masked, i, c), `${JSON.stringify(text)} line ${i} col ${c}`);
      }
    }
  });
});

describe('noSlop:banned-line - the whole added-line pass stays linear on hostile 1 MB lines', () => {
  // The pass is checkBannedLines (everything noSlop:banned-line does). The module's other rules are not timed here:
  // `todo-marker` in no-slop-code.js is quadratic on a line of many markers (a slice per match) and is a separate fix.
  const Diff = require('../src/modules/no-slop-diff');
  const MB = 1000000;
  const hostile = {
    quotedMarkers: `x = ${'"a" TODO '.repeat(MB / 10)};\n`,
    commentMarkers: `// ${'TODO '.repeat(MB / 5)}\n`,
    xxxArray: `export const a = [${'"xxx",'.repeat(MB / 6)}];\n`,
    placeholders: `const a = "${'placeholder '.repeat(MB / 12)}";\n`,
    commentPlaceholders: `// ${'a placeholder b '.repeat(MB / 16)}\n`,
  };
  for (const [name, text] of Object.entries(hostile)) {
    it(`${name}: under 1 s`, () => {
      const root = makeTempDir('gt-noslop-perf-');
      git(root, 'init', '-q', '-b', 'trunk');
      fs.writeFileSync(path.join(root, 'seed.txt'), 'seed\n');
      git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'base'); git(root, 'tag', 'base');
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/h.js'), text);
      git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'change');
      const config = Object.assign(new GateTestConfig(root), { _runnerOptions: { against: 'base' } });
      const result = { checks: [], addCheck(n, p, d = {}) { this.checks.push({ name: n, passed: p, ...d }); } };
      const times = [1, 2].map(() => {
        const t0 = Date.now();
        Diff.checkBannedLines(new NoSlopModule(), { root, config, result, marker: /no-slop-ok/, exts: ['.js'] });
        return Date.now() - t0;
      });
      assert.ok(Math.min(...times) < 1000, `took ${times} ms`);
    });
  }
});
