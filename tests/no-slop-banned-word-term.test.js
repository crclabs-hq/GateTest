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
  ['src/core/message-vocabulary.js', 'const PLACEHOLDER = /^(?:\\$?\\{([A-Za-z]{1,24})\\}|%[sd]|\\{\\d{1,2}\\})$/;\n'],
  ['src/core/message-vocabulary.js', 'export const f = (trailing) => {\n  const ph = PLACEHOLDER.exec(trailing);\n  return ph;\n};\n'],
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
 ],
 [
  "js",
  "// renders a placeholder until the real chart is built"
 ],
 [
  "js",
  "// show a placeholder; real component not done"
 ],
 [
  "js",
  "// displays the placeholder, need to implement"
 ],
 [
  "js",
  "// keep the placeholder, API not ready"
 ],
 [
  "js",
  "// set a placeholder response"
 ],
 [
  "js",
  "// creates placeholder data"
 ],
 [
  "js",
  "// creates placeholder users for the demo"
 ],
 [
  "js",
  "// falls back to a placeholder because the feature is unfinished"
 ],
 [
  "js",
  "// the placeholder is shown because we have not built this"
 ],
 [
  "js",
  "// placeholder is empty, implement"
 ],
 [
  "js",
  "// placeholder stays, feature pending"
 ],
 [
  "js",
  "// placeholder is missing real content"
 ],
 [
  "js",
  "// hide the placeholder once this is implemented"
 ],
 [
  "js",
  "// the placeholder is displayed since billing is not built"
 ],
 [
  "js",
  "// placeholder is rendered here, replace with chart later"
 ],
 [
  "js",
  "// renders the placeholder while we wait for the designer"
 ],
 [
  "js",
  "// shows a placeholder card, no real data source"
 ],
 [
  "js",
  "// we show a placeholder because search is broken"
 ],
 [
  "js",
  "// the placeholder appears when the integration is missing"
 ],
 [
  "js",
  "// settles into a placeholder because the worker is not written"
 ],
 [
  "js",
  "// creates a placeholder user object"
 ],
 [
  "js",
  "// set the placeholder text, copy is not final"
 ],
 [
  "js",
  "// keep a placeholder in place of the graph"
 ],
 [
  "js",
  "// show the placeholder instead of the map"
 ],
 [
  "js",
  "// placeholder is hidden once the backend exists"
 ],
 [
  "js",
  "// the placeholder is replaced by real data when someone builds the endpoint"
 ],
 [
  "js",
  "// the placeholder stays visible, real list not done"
 ],
 [
  "js",
  "// renders a placeholder list; needs a real query"
 ],
 [
  "js",
  "// displays a placeholder tile, product team has not decided"
 ],
 [
  "js",
  "// is shown as a placeholder because the API is missing"
 ],
 [
  "js",
  "// placeholder rows, real query not written"
 ],
 [
  "js",
  "// placeholder entries \u2014 hook up the DB"
 ],
 [
  "js",
  "// placeholder sections, design pending"
 ],
 [
  "js",
  "// placeholder elements"
 ],
 [
  "js",
  "// placeholder names, need real ones"
 ],
 [
  "js",
  "// placeholder sizes, tune"
 ],
 [
  "js",
  "// placeholder token, swap for the real secret"
 ],
 [
  "js",
  "// placeholder option"
 ],
 [
  "js",
  "// template placeholder, write the real email"
 ],
 [
  "js",
  "// query placeholder \u2014 write the SQL"
 ],
 [
  "js",
  "// upload placeholder, storage not wired"
 ],
 [
  "js",
  "// search placeholder, no backend"
 ],
 [
  "js",
  "// avatar placeholder, use real images"
 ],
 [
  "js",
  "// placeholder prop"
 ],
 [
  "js",
  "// placeholder attribute value, fix later"
 ],
 [
  "js",
  "// placeholder slot, nothing renders here yet"
 ],
 [
  "js",
  "// placeholder syntax, parser unfinished"
 ],
 [
  "js",
  "// placeholder colour, brand not chosen"
 ],
 [
  "js",
  "// placeholder heights, measure properly"
 ],
 [
  "js",
  "// placeholder dimensions, guess"
 ],
 [
  "js",
  "// placeholder divs, build the layout"
 ],
 [
  "js",
  "// placeholder words, write the copy"
 ],
 [
  "js",
  "// placeholder forms, build real forms"
 ],
 [
  "js",
  "// input placeholder, write real hint text"
 ],
 [
  "js",
  "// select placeholder, options not loaded from API"
 ],
 [
  "js",
  "// sql placeholder, real query pending"
 ],
 [
  "js",
  "// interpolation placeholder \u2014 real string missing"
 ],
 [
  "js",
  "// drag placeholder, drop logic not written"
 ],
 [
  "js",
  "// drop placeholder, handler not implemented"
 ],
 [
  "js",
  "// the 50 %s placeholder rows are fake"
 ],
 [
  "js",
  "// placeholder {name} \u2014 real name lookup not built"
 ],
 [
  "js",
  "// build {name} placeholder properly"
 ],
 [
  "js",
  "// placeholder for the %s value, wire the real one"
 ],
 [
  "js",
  "// placeholder in the form; wire the real submit"
 ],
 [
  "js",
  "// placeholder in the field, copy not approved"
 ],
 [
  "js",
  "// Placeholder Component for the dashboard"
 ],
 [
  "js",
  "// \"Dashboard\" placeholder"
 ],
 [
  "js",
  "// `placeholder` implementation"
 ],
 [
  "js",
  "// Stats Chart Placeholder"
 ],
 [
  "js",
  "// <Placeholder /> to be swapped for the real widget"
 ],
 [
  "js",
  "// \"Settings\" placeholder page"
 ],
 [
  "js",
  "// Reports Page Placeholder"
 ],
 [
  "js",
  "// Profile Card Placeholder"
 ],
 [
  "js",
  "// this is a placeholder; placeholder words below are fake"
 ],
 [
  "js",
  "// is a placeholder for placeholder names"
 ],
 [
  "js",
  "// a placeholder for the placeholder detector, not built"
 ],
 [
  "js",
  "// placeholder words: this is a placeholder anyway"
 ],
 [
  "js",
  "// just a simple basic rough placeholder"
 ],
 [
  "js",
  "// only for the demo: placeholder"
 ],
 [
  "js",
  "// still using a really crude placeholder"
 ],
 [
  "js",
  "// not implemented \u2014 see placeholder"
 ],
 [
  "js",
  "// need to implement; placeholder"
 ],
 [
  "js",
  "// unfinished placeholder"
 ],
 [
  "js",
  "// incomplete placeholder"
 ],
 [
  "js",
  "// WIP placeholder"
 ],
 [
  "js",
  "// draft placeholder"
 ],
 [
  "js",
  "// rough placeholder"
 ],
 [
  "js",
  "// crude placeholder"
 ],
 [
  "js",
  "// basic placeholder"
 ],
 [
  "js",
  "// simple placeholder"
 ],
 [
  "js",
  "// static placeholder"
 ],
 [
  "js",
  "// hardcoded placeholder"
 ],
 [
  "js",
  "// placeholder impl"
 ],
 [
  "js",
  "// placeholder, do not merge"
 ],
 [
  "js",
  "// placeholder - needs design"
 ],
 [
  "js",
  "// placeholder pending review"
 ],
 [
  "js",
  "// swap out the placeholder"
 ],
 [
  "js",
  "// get rid of the placeholder"
 ],
 [
  "js",
  "// delete placeholder"
 ],
 [
  "js",
  "// update placeholder with real copy"
 ],
 [
  "js",
  "// change this placeholder"
 ],
 [
  "js",
  "// finish placeholder"
 ],
 [
  "js",
  "// implement instead of placeholder"
 ],
 [
  "js",
  "// real version instead of this placeholder"
 ],
 [
  "js",
  "// pretend placeholder"
 ],
 [
  "js",
  "// lorem placeholder"
 ],
 [
  "js",
  "// obviously a placeholder"
 ],
 [
  "js",
  "// (placeholder)"
 ],
 [
  "js",
  "// NOTE: placeholder"
 ],
 [
  "js",
  "// N.B. placeholder values"
 ],
 [
  "js",
  "/* PLACEHOLDER */"
 ],
 [
  "js",
  "// Placeholder"
 ],
 [
  "js",
  "//placeholder"
 ],
 [
  "js",
  "/**\n * placeholder\n */"
 ],
 [
  "js",
  "foo(); // placeholder"
 ],
 [
  "js",
  "foo(); // placeholder implementation"
 ],
 [
  "js",
  "// TODO later\n// placeholder"
 ],
 [
  "js",
  "// not built yet\n// placeholder"
 ],
 [
  "js",
  "// placeholder text"
 ],
 [
  "js",
  "// placeholder content"
 ],
 [
  "js",
  "// placeholder data"
 ],
 [
  "js",
  "// placeholder values"
 ],
 [
  "js",
  "// placeholder copy"
 ],
 [
  "js",
  "// placeholder screen"
 ],
 [
  "js",
  "// placeholder logic"
 ],
 [
  "js",
  "// placeholder handler"
 ],
 [
  "js",
  "// placeholder response"
 ],
 [
  "js",
  "// placeholder check"
 ],
 [
  "js",
  "// placeholder metrics"
 ],
 [
  "js",
  "// this is the placeholder"
 ],
 [
  "js",
  "// using placeholder numbers"
 ],
 [
  "js",
  "// fake data as placeholder"
 ],
 [
  "js",
  "// mock placeholder"
 ],
 [
  "js",
  "// the real chart replaces the placeholder"
 ],
 [
  "js",
  "// placeholder; revisit"
 ],
 [
  "js",
  "// placeholder (revisit)"
 ],
 [
  "js",
  "// placeholder \u2013 nothing here"
 ],
 [
  "js",
  "// shows placeholder pricing"
 ],
 [
  "js",
  "// shows the placeholder logo"
 ],
 [
  "js",
  "// render placeholder"
 ],
 [
  "js",
  "// renders placeholder"
 ],
 [
  "js",
  "// render a placeholder card"
 ],
 [
  "js",
  "// placeholder shown for users without a plan, billing not implemented"
 ],
 [
  "js",
  "// displays placeholder text while the feature is built"
 ],
 [
  "js",
  "// keeps the placeholder until the product ships"
 ],
 [
  "js",
  "// the dashboard displays placeholder stats"
 ],
 [
  "js",
  "// the table renders placeholder rows from a fixture"
 ],
 [
  "js",
  "// placeholder appears for every user"
 ],
 [
  "js",
  "// replaces the placeholder with nothing"
 ],
 [
  "js",
  "// placeholder is empty"
 ],
 [
  "js",
  "// placeholder is missing"
 ],
 [
  "js",
  "// placeholder is unknown"
 ],
 [
  "js",
  "// placeholder is hidden"
 ],
 [
  "js",
  "// placeholder is visible"
 ],
 [
  "js",
  "// placeholder is altered"
 ],
 [
  "js",
  "// placeholder gets replaced later"
 ],
 [
  "js",
  "// placeholder becomes real once the db is wired"
 ],
 [
  "js",
  "<div>{/* Stats Chart Placeholder */}\n<div className=\"h-64\"></div></div>"
 ],
 [
  "js",
  "<div>{/* Stats Chart Placeholder */}</div>"
 ],
 [
  "js",
  "// show the placeholder; to be done properly"
 ],
 [
  "js",
  "// the placeholder is shown for unbuilt pages"
 ],
 [
  "js",
  "// the placeholder is shown for unimplemented tabs"
 ],
 [
  "js",
  "// renders the placeholder; proper chart to follow"
 ],
 [
  "js",
  "// shows the placeholder for unimplemented tabs"
 ],
 [
  "js",
  "// the placeholder is shown; revisit"
 ],
 [
  "js",
  "// the placeholder is shown, revisit"
 ],
 [
  "js",
  "// the placeholder is shown (revisit)"
 ],
 [
  "js",
  "// keep the placeholder, awaiting design"
 ],
 [
  "js",
  "// the placeholder is shown until the redesign lands"
 ],
 [
  "js",
  "// the placeholder is shown until design is done"
 ],
 [
  "js",
  "// the placeholder is shown while awaiting design"
 ],
 [
  "js",
  "// the placeholder is shown when the page is unbuilt"
 ],
 [
  "js",
  "// the placeholder is shown on unfinished pages"
 ],
 [
  "js",
  "// avatar placeholder \u2014 swap for uploads eventually"
 ],
 [
  "js",
  "// avatar placeholder swap for uploads eventually"
 ],
 [
  "js",
  "// search placeholder (no results API)"
 ],
 [
  "js",
  "// search placeholder (results API in v2)"
 ],
 [
  "js",
  "// upload placeholder for v2"
 ],
 [
  "js",
  "// upload placeholder (v2)"
 ],
 [
  "js",
  "// <Placeholder /> to be swapped"
 ],
 [
  "js",
  "// <Placeholder /> swap later-ish soon"
 ],
 [
  "js",
  "// <Placeholder /> revisit"
 ],
 [
  "js",
  "// `placeholder` implementation to follow"
 ],
 [
  "js",
  "// the placeholder attribute, revisit"
 ],
 [
  "js",
  "// placeholder prop, revisit"
 ],
 [
  "js",
  "// revisit: shows the placeholder"
 ],
 [
  "js",
  "// JIRA-123: shows the placeholder"
 ],
 [
  "js",
  "// next sprint: shows the placeholder"
 ],
 [
  "js",
  "// TICKET-5 the placeholder is shown"
 ],
 [
  "js",
  "// the placeholder is shown; see issue #12"
 ],
 [
  "js",
  "// the placeholder is shown (hardcoded)"
 ],
 [
  "js",
  "// the placeholder is shown; hacky"
 ],
 [
  "js",
  "// the placeholder is shown; kludge"
 ],
 [
  "js",
  "// the placeholder is shown; test data"
 ],
 [
  "js",
  "// the placeholder is shown; example only"
 ],
 [
  "js",
  "// the placeholder is shown; made up numbers"
 ],
 [
  "js",
  "// the placeholder is shown; blocked on design"
 ],
 [
  "js",
  "// the placeholder is shown, ideally a real chart"
 ],
 [
  "js",
  "// the placeholder is shown, should be a chart"
 ],
 [
  "js",
  "// the placeholder is shown and the chart will come soon"
 ],
 [
  "js",
  "// the placeholder is shown and we will replace it"
 ],
 [
  "js",
  "// the placeholder is shown, polish"
 ],
 [
  "js",
  "// the placeholder is shown; cleanup"
 ],
 [
  "js",
  "// the placeholder is shown. Rework"
 ],
 [
  "js",
  "// the placeholder is shown. Fix properly."
 ],
 [
  "js",
  "// renders the placeholder; unbuilt pages"
 ],
 [
  "js",
  "// renders the placeholder; have to do this properly"
 ],
 [
  "js",
  "// renders the placeholder; lorem ipsum"
 ],
 [
  "js",
  "// renders the placeholder; boilerplate"
 ],
 [
  "js",
  "// renders the placeholder; canned"
 ],
 [
  "js",
  "// the placeholder is shown; unwritten copy"
 ],
 [
  "js",
  "// the placeholder is shown; properly later-ish"
 ],
 [
  "js",
  "// the placeholder is shown; ought to be a chart"
 ],
 [
  "js",
  "// the placeholder is shown; xxx"
 ],
 [
  "js",
  "// the placeholder is shown; prototype"
 ],
 [
  "js",
  "// the placeholder is shown; simulated"
 ],
 [
  "js",
  "// keep the placeholder, unimplemented tabs"
 ],
 [
  "js",
  "// keep the placeholder, actual chart to follow"
 ],
 [
  "js",
  "// keep the placeholder, want to do this properly"
 ],
 [
  "js",
  "// keep the placeholder, ???"
 ],
 [
  "js",
  "// keep the placeholder, poc"
 ],
 [
  "js",
  "// keep the placeholder, pretend"
 ],
 [
  "js",
  "// avatar placeholder \u2014 unbuilt pages"
 ],
 [
  "js",
  "// avatar placeholder \u2014 proper chart to follow"
 ],
 [
  "js",
  "// avatar placeholder \u2014 have to do this properly"
 ],
 [
  "js",
  "// avatar placeholder \u2014 lorem ipsum"
 ],
 [
  "js",
  "// avatar placeholder \u2014 boilerplate"
 ],
 [
  "js",
  "// avatar placeholder \u2014 canned"
 ],
 [
  "js",
  "// upload placeholder (unwritten copy)"
 ],
 [
  "js",
  "// upload placeholder (properly later-ish)"
 ],
 [
  "js",
  "// upload placeholder (ought to be a chart)"
 ],
 [
  "js",
  "// upload placeholder (xxx)"
 ],
 [
  "js",
  "// upload placeholder (prototype)"
 ],
 [
  "js",
  "// upload placeholder (simulated)"
 ],
 [
  "js",
  "// search placeholder unimplemented tabs"
 ],
 [
  "js",
  "// search placeholder actual chart to follow"
 ],
 [
  "js",
  "// search placeholder want to do this properly"
 ],
 [
  "js",
  "// search placeholder ???"
 ],
 [
  "js",
  "// search placeholder poc"
 ],
 [
  "js",
  "// search placeholder pretend"
 ],
 [
  "js",
  "// <Placeholder /> unbuilt pages"
 ],
 [
  "js",
  "// <Placeholder /> proper chart to follow"
 ],
 [
  "js",
  "// <Placeholder /> have to do this properly"
 ],
 [
  "js",
  "// <Placeholder /> lorem ipsum"
 ],
 [
  "js",
  "// <Placeholder /> boilerplate"
 ],
 [
  "js",
  "// <Placeholder /> canned"
 ],
 [
  "js",
  "// shows the placeholder for actual chart to follow"
 ],
 [
  "js",
  "// shows the placeholder for want to do this properly"
 ],
 [
  "js",
  "// shows the placeholder for ???"
 ],
 [
  "js",
  "// shows the placeholder for poc"
 ],
 [
  "js",
  "// shows the placeholder for pretend"
 ],
 [
  "js",
  "// the placeholder prop, unbuilt pages"
 ],
 [
  "js",
  "// the placeholder prop, proper chart to follow"
 ],
 [
  "js",
  "// the placeholder prop, have to do this properly"
 ],
 [
  "js",
  "// the placeholder prop, lorem ipsum"
 ],
 [
  "js",
  "// the placeholder prop, boilerplate"
 ],
 [
  "js",
  "// the placeholder prop, canned"
 ],
 [
  "js",
  "// unwritten copy: shows the placeholder"
 ],
 [
  "js",
  "// properly later-ish: shows the placeholder"
 ],
 [
  "js",
  "// ought to be a chart: shows the placeholder"
 ],
 [
  "js",
  "// xxx: shows the placeholder"
 ],
 [
  "js",
  "// prototype: shows the placeholder"
 ],
 [
  "js",
  "// simulated: shows the placeholder"
 ],
 [
  "js",
  "// show the placeholder unimplemented tabs"
 ],
 [
  "js",
  "// show the placeholder actual chart to follow"
 ],
 [
  "js",
  "// show the placeholder want to do this properly"
 ],
 [
  "js",
  "// show the placeholder ???"
 ],
 [
  "js",
  "// show the placeholder poc"
 ],
 [
  "js",
  "// show the placeholder pretend"
 ],
 [
  "js",
  "// `placeholder` unbuilt pages"
 ],
 [
  "js",
  "// `placeholder` proper chart to follow"
 ],
 [
  "js",
  "// `placeholder` have to do this properly"
 ],
 [
  "js",
  "// `placeholder` lorem ipsum"
 ],
 [
  "js",
  "// `placeholder` boilerplate"
 ],
 [
  "js",
  "// `placeholder` canned"
 ],
 [
  "js",
  "// renders placeholder unwritten copy"
 ],
 [
  "js",
  "// renders placeholder properly later-ish"
 ],
 [
  "js",
  "// renders placeholder ought to be a chart"
 ],
 [
  "js",
  "// renders placeholder xxx"
 ],
 [
  "js",
  "// renders placeholder prototype"
 ],
 [
  "js",
  "// renders placeholder simulated"
 ]
]
// Quiet twins: only the forms that survive the unfinished-work token rule, the end-of-noun-phrase rule and the clause-break rule.
const COMMENT_TERMS = [
 [
  "js",
  "// the placeholder is shown until load\nexport const a = 1;\n"
 ],
 [
  "js",
  "// Shows an upload placeholder after the block\nexport const a = 1;\n"
 ],
 [
  "js",
  "// Calculate placeholder height from the font size\nexport const a = 1;\n"
 ],
 [
  "js",
  "// would hide its placeholder.\nexport const a = 1;\n"
 ],
 [
  "js",
  "// Replaces the placeholder with markdown\nexport const a = 1;\n"
 ],
 [
  "js",
  "// format placeholder\nexport const a = 1;\n"
 ],
 [
  "js",
  "// ghost placeholder\nexport const a = 1;\n"
 ],
 [
  "js",
  "// a placeholder colour\nexport const a = 1;\n"
 ],
 [
  "js",
  "// the select placeholder is shown while loading\nexport const a = 1;\n"
 ],
 [
  "js",
  "// the placeholder is replaced when the list is empty\nexport const a = 1;\n"
 ],
 [
  "js",
  "// the lifted copy settles into the placeholder\nexport const a = 1;\n"
 ],
 [
  "js",
  "// render a drop placeholder\nexport const a = 1;\n"
 ],
 [
  "js",
  "// the generic placeholder shows\nexport const a = 1;\n"
 ],
 [
  "js",
  "// the placeholderText prop\nexport const a = 1;\n"
 ],
 [
  "js",
  "// Without it the generic placeholder shows.\nexport const a = 1;\n"
 ],
 [
  "js",
  "// is shown as the placeholder\nexport const a = 1;\n"
 ],
 [
  "js",
  "// AvatarPlaceholder wraps the image\nexport const a = 1;\n"
 ]
];

// Branch lines the unfinished-work token rule makes fire again (they fire on main too): the word `not` / `never`
// anywhere in the comment means no term evidence can quiet it. The owner rewords them or marks them no-slop-ok.
const FIRES_AGAIN = [
  doc('An interpolation placeholder is a slot for text, not text: `{name}`, `%s`, `{0}`.'),
  doc('a placeholder is missing, duplicated, altered or unknown. A file is never'),
  doc('example. A placeholder word merely occurring inside a random body is not one.'),
  '// the placeholder attribute is not announced by screen readers\nexport const a = 1;\n',
  // the structural rule: evidence quiets only a comment that is nothing else
  '/** Shows an upload placeholder after the block at `position` (default: the caret block). */\nexport const a = 1;\n',
  '/** Replaces the placeholder with `markdown`, as blocks after its block. Empty markdown cancels it. */\nexport const a = 1;\n',
  doc('lone symbol, an interpolation placeholder (`{name}`, `%s`), a file extension from a short'),
  doc("neutralised span becomes a placeholder carrying the block's nonce and an"),
  doc('Placeholders are recognised only in a recognised placeholder FORM: the whole', 'body is mask characters, or placeholder words, or an exact published'),
];

describe('noSlop:banned-line - placeholder in comments fires unless the comment names the UI concept', () => {
  COMMENT_STUBS.forEach(([ext, text], i) => it(`stub ${i + 1}: ${text.trim().slice(0, 60)}`, async () => fires(`src/c${String(i).padStart(3, '0')}.${ext}`, `${text}\n`)));
  COMMENT_TERMS.forEach(([ext, text], i) => it(`term ${i + 1}: ${text.trim().split('\n')[0].slice(0, 60)}`, async () => quiet(`src/t${String(i).padStart(3, '0')}.${ext}`, text)));
  FIRES_AGAIN.forEach((text, i) => it(`fires again ${i + 1}: ${text.trim().split('\\n').find((l) => /placeholder/.test(l)).trim().slice(0, 60)}`, async () => fires(`src/f${i}.js`, text)));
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
  const hostile = {
    quotedMarkers: (n) => `x = ${'"a" TODO '.repeat(n / 10)};\n`,
    commentMarkers: (n) => `// ${'TODO '.repeat(n / 5)}\n`,
    xxxArray: (n) => `export const a = [${'"xxx",'.repeat(n / 6)}];\n`,
    placeholders: (n) => `const a = "${'placeholder '.repeat(n / 12)}";\n`,
    commentPlaceholders: (n) => `// ${'a placeholder b '.repeat(n / 16)}\n`,
  };
  /** Best of three passes over one hostile line of about `n` bytes, in ms. */
  const timePass = (make, n) => {
    const root = makeTempDir('gt-noslop-perf-');
    git(root, 'init', '-q', '-b', 'trunk');
    fs.writeFileSync(path.join(root, 'seed.txt'), 'seed\n');
    git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'base'); git(root, 'tag', 'base');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/h.js'), make(n));
    git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'change');
    const config = Object.assign(new GateTestConfig(root), { _runnerOptions: { against: 'base' } });
    const result = { checks: [], addCheck(nm, p, d = {}) { this.checks.push({ name: nm, passed: p, ...d }); } };
    return Math.min(...[1, 2, 3].map(() => {
      const t0 = Date.now();
      Diff.checkBannedLines(new NoSlopModule(), { root, config, result, marker: /no-slop-ok/, exts: ['.js'] });
      return Date.now() - t0;
    }));
  };
  for (const [name, make] of Object.entries(hostile)) {
    it(`${name}: under 1 s, or linear when the machine is loaded`, () => {
      const big = timePass(make, 1000000);
      if (big < 1000) return;
      // A loaded machine slows every pass; linearity is what the bound protects: 10x the input must cost about 10x
      // (a quadratic pass costs 100x), whatever the load.
      const small = timePass(make, 100000);
      assert.ok(big < 30 * Math.max(small, 5), `1 MB took ${big} ms, 100 KB took ${small} ms: not linear`);
    });
  }
});
