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
  ['src/b.js', "export const fmt = 'xxx-xxxx';\nexport const a = ['xxx', 'yyy'];\n"],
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
];

describe('noSlop:banned-line - the word as the subject of the code is quiet', () => {
  TERMS.concat(EXTRA_TERMS).forEach(([rel, text], i) => it(`term ${i + 1}: ${rel}`, async () => quiet(rel, text)));
});

describe('noSlop:banned-line - the stub forms still fire (the control pair)', () => {
  STUBS.forEach(([rel, text]) => it(`stub ${rel}: ${text.split('\n').find((l) => l.trim()).trim().slice(0, 50)}`, async () => fires(rel, text)));
  it('a marker word in a deliberate case is silenced by the marker comment, unchanged', async () => {
    await quiet('src/a.js', '// no-slop-ok: the word is the subject of this fixture\n// TODO: x\n');
  });
  it('there are at least 25 stub shapes', () => assert.ok(STUBS.length >= 25));
});

describe('noSlop:banned-line - the word regexes stay linear', () => {
  it('1 MB hostile lines are judged in under 500 ms', async () => {
    const { markerIsStub, placeholderStubs } = require('../src/modules/no-slop-banned-words');
    const kind = () => 'comment';
    // benign hostile: no stub, so nothing short-circuits and every match is judged
    for (const line of [`// ${'TODO, '.repeat(170000)}`, `// ${'a placeholder b '.repeat(60000)}`]) {
      const times = [1, 2, 3].map(() => { // best of three: a loaded machine must not fail a linear-time check
        const t = Date.now();
        for (const m of line.matchAll(/TODO/g)) markerIsStub(line, m, 'comment');
        placeholderStubs(line, kind, true);
        return Date.now() - t;
      });
      assert.ok(Math.min(...times) < 500, `took ${times} ms`);
    }
  });
});
