'use strict';
/**
 * noSlop:banned-line - a marker word that is the SUBJECT of the code is quiet, a marker word that IS an
 * unfinished marker still fires (Doctrine 3: every quiet line has a firing twin). The TERM lines are real lines
 * measured on open PRs the added-line gate turned red on (2026-11-23); the STUB lines are the nearest real
 * defect each exemption could hide. Each table is one git repo and one module run (tests/helpers/no-slop-scan.js).
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert');
const { doc, scanFiles } = require('./helpers/no-slop-scan');

// The real lines (source file, then the line as written).
const TERMS = [
  ['src/core/message-vocabulary.js', 'const PLACEHOLDER = /^(?:\\$?\\{([A-Za-z]{1,24})\\}|%[sd]|\\{\\d{1,2}\\})$/;\n'],
  ['src/core/message-vocabulary.js', 'export const f = (trailing) => {\n  const ph = PLACEHOLDER.exec(trailing);\n  return ph;\n};\n'],
  ['website/app/lib/credential-formats.js', "const WORDS = new Set([\n  'dummy', 'fake', 'sample', 'token', 'secret', 'goes', 'api', 'test', 'id', 'value', 'xxx']);\n"],
  ['website/app/lib/credential-formats.js', doc('True only when the WHOLE body is a placeholder: masks, placeholder words, or a published example.')],
  ['website/app/lib/fix-path-screening.js', "const PLACEHOLDER = '\\u27e6gt:';\n"],
  ['website/app/badge/page.tsx', 'export const A = () => {\n  const placeholder = "owner/repo";\n  return <input placeholder={placeholder} />;\n};\n'],
];
const EXTRA_TERMS = [
  ['src/a.js', "export const mask = 'sk-xxx...xxx';\n"],
  ['src/b.js', "export const fmt = 'xxx-xxxx';\nexport const a = ['dummy', 'tbd', 'xxx'];\n"],
  ['src/d.js', 'export const isPlaceholder = (v) => /^(?:x+|placeholder)$/i.test(v);\n'],
  ['src/e.js', 'export const same = (v) => v === "placeholder";\n'],
  ['src/f.js', 'export const o = { placeholder: "Search" };\n'],
  ['src/g.js', 'export const msg = "a placeholder is missing, duplicated or altered";\n'],
];

// The stub forms: every one must keep firing.
const STUBS = [
  // the marker-run and word-list rule (review 6): a list of terms is quiet only when it is nothing but the list
  ['src/k01.js', '// TODO/FIXME/HACK: finish this\n'],
  ['src/k02.js', '// TODO, FIXME and HACK this later\n'],
  ['src/k03.js', '// finish TODO/FIXME/HACK before merge\n'],
  ['src/k04.js', '// FIXME/TODO/XXX implement this properly\n'],
  ['src/k05.js', '// TODO, FIXME, HACK \u2014 all of these still need doing\n'],
  ['src/k06.js', '// TODO / FIXME / HACK then real work text\n'],
  ['src/k07.js', 'x(); // TODO/FIXME/HACK\n'],
  ['src/k08.js', 'throw new Error("todo fixme not done yet");\n'],
  ['src/k09.js', 'export const f = () => "todo fixme finish this";\n'],
  ['src/k10.js', 'export const s = "todo fixme later please";\n'],
  ['src/k11.js', 'export const s = "fixme todo this is broken";\n'],
  ['src/k12.js', 'export const s = "todo, fixme, later, ok";\n'],
  ['src/k13.js', 'export const s = "hack xxx temp workaround";\n'],
  ['src/k14.js', '// TODO, TODO, TODO\n'],
  // the lines that used to be quiet as prose lists on the red branches: they fire now (their owners reword them)
  ['src/k15.js', "export const RULE = '- NEVER introduce: console.error in library code, TODO/FIXME/HACK/XXX comments, eval() calls';\n"],
  ['src/k16.js', "export const WORDS = 'okay fine sure ok yes nah because reason given sorry todo tbd fixme xxx none nothing';\n"],
  ['src/k17.js', '// the screen rejects TODO, FIXME, HACK and XXX markers\nexport const a = 1;\n'],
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
  ['src/n01.js', '// matches TODO/FIXME/HACK/XXX markers\nexport const a = 1;\n'],
  ['src/n02.js', '// TODO/FIXME/XXX\nexport const a = 1;\n'],
  ['src/n03.js', 'export const l = "TODO/FIXME/XXX";\n'],
  ['src/n04.js', 'export const s = "TODO|FIXME|XXX";\n'],
  ['src/n05.js', 'export const a = ["todo", "doing", "done"];\n'],
  ['src/n06.js', 'export const a = ["xxx", "yyy", "zzz"];\n'],
  ['src/n07.js', 'export const r = "/TODO/";\n'],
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


const TERM_CASES = TERMS.concat(EXTRA_TERMS, MORE_TERMS).map(([rel, text], i) => [`term${i}/${rel}`, text, rel]);
const STUB_CASES = STUBS.map(([rel, text], i) => [`stub${i}/${rel}`, text, rel]);
const MARK_CASE = ['mark/src/a.js', '// no-slop-ok: the word is the subject of this fixture\n// TODO: x\n'];
let found;
before(async () => { found = await scanFiles([...TERM_CASES, ...STUB_CASES, MARK_CASE].map(([key, text]) => [key, text])); });

describe('noSlop:banned-line - the word as the subject of the code is quiet', () => {
  TERM_CASES.forEach(([key, text, rel], i) => it(`term ${i + 1}: ${rel}`, () => {
    assert.deepStrictEqual(found.get(key).map((c) => `${c.line}: ${c.message}`), [], `quiet for ${JSON.stringify(text)}`);
  }));
});

describe('noSlop:banned-line - the stub forms still fire (the control pair)', () => {
  STUB_CASES.forEach(([key, text, rel]) => it(`stub ${rel}: ${text.split('\n').find((l) => l.trim()).trim().slice(0, 50)}`, () => {
    assert.ok(found.get(key).length >= 1, `fires for ${JSON.stringify(text)}`);
  }));
  it('a marker word in a deliberate case is silenced by the marker comment, unchanged', () => {
    assert.deepStrictEqual(found.get(MARK_CASE[0]).map((c) => c.line), []);
  });
  it('there are at least 25 stub shapes', () => assert.ok(STUBS.length >= 25));
});
