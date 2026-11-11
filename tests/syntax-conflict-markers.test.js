'use strict';
// syntax:conflict-marker. Shape taken from a real defect (issue 21430, item 6):
// merges kept both sides of conflicts in a status document. Controls: the real
// block fires in .md/.json/.ts/diff3/no-trailing-newline; idioms that merely
// look like markers stay quiet.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SyntaxModule = require('../src/modules/syntax');
const { findConflictMarkers } = require('../src/modules/syntax-conflict-markers');

const lines = (rel, text) => findConflictMarkers(text, rel).map((m) => m.line);
const BLOCK = ['<<<<<<< HEAD', 'ours', '=======', 'theirs', '>>>>>>> feature/x'].join('\n');

describe('conflict markers: FIRES', () => {
  it('a real block in .md, .json and .ts', () => {
    for (const rel of ['STATUS.md', 'a.json', 'a.ts']) {
      assert.deepStrictEqual(lines(rel, `intro\n${BLOCK}\nend\n`), [2, 4, 6], rel);
    }
  });
  it('a diff3 block with the base section', () => {
    const t = '<<<<<<< HEAD\na\n||||||| merged common ancestors\nb\n=======\nc\n>>>>>>> topic\n';
    assert.deepStrictEqual(lines('x.yml', t), [1, 3, 5, 7]);
  });
  it('a block at the very end with no trailing newline', () => {
    assert.deepStrictEqual(lines('x.json', `{}\n${BLOCK}`), [2, 4, 6]);
  });
  it('an opening marker in Markdown that is NOT inside a fence', () => {
    const t = '```\nfenced\n```\n\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> b\n';
    assert.deepStrictEqual(lines('R.md', t), [5, 7, 9]);
  });
  it('a lockfile with CRLF endings', () => {
    assert.strictEqual(lines('yarn.lock', BLOCK.replace(/\n/g, '\r\n')).length, 3);
  });
});

describe('conflict markers: QUIET', () => {
  const quiet = (rel, text) => assert.deepStrictEqual(lines(rel, text), [], rel);
  it('Markdown setext heading and RST title', () => {
    quiet('a.md', 'Title\n=======\n\ntext\n');
    quiet('a.rst', '=======\nTitle\n=======\n\nbody\n');
  });
  it('a lone separator', () => quiet('a.txt', 'a\n=======\nb\n'));
  it('markers documented inside a Markdown fence', () => {
    quiet('d.md', 'Example:\n```\n' + BLOCK + '\n```\n');
    quiet('d.md', '~~~text\n' + BLOCK + '\n~~~\n');
  });
  it('markers as a string literal or indented text', () => {
    quiet('t.js', `const s = '<<<<<<< HEAD\\nx\\n=======\\ny\\n>>>>>>> b';\n`);
    quiet('t.ts', 'const s = `\n' + BLOCK + '\n`;\n');
    quiet('t.md', '    <<<<<<< HEAD\n    =======\n    >>>>>>> b\n');
  });
  it('a .diff / .patch file and a file of diff lines', () => {
    quiet('a.diff', BLOCK + '\n');
    quiet('a.patch', BLOCK + '\n');
    quiet('x', '+<<<<<<< HEAD\n+ours\n+=======\n+theirs\n+>>>>>>> b\n');
  });
  it('an unlabelled <<<<<<< ruler with no closer', () => {
    quiet('r.txt', '<<<<<<<\nart\n<<<<<<<<<<<<<<<\n');
  });
  it('a binary file', () => quiet('b.bin', '\u0000\u0000\n' + BLOCK + '\n'));
});

describe('conflict markers: through the syntax module', () => {
  it('raises an error with the id style and stays quiet on a clean tree', async () => {
    const root = makeTempDir('gt-cm-');
    fs.writeFileSync(path.join(root, 'S.md'), `# S\n${BLOCK}\n`);
    fs.writeFileSync(path.join(root, 'ok.md'), 'Title\n=======\n');
    const checks = [];
    const result = { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
    await new SyntaxModule().run(result, { projectRoot: root });
    const hits = checks.filter((c) => c.name.startsWith('syntax:conflict-marker:'));
    assert.deepStrictEqual(hits.map((c) => c.name), ['syntax:conflict-marker:S.md:2', 'syntax:conflict-marker:S.md:4', 'syntax:conflict-marker:S.md:6']);
    assert.ok(hits.every((c) => c.severity === 'error' && c.passed === false));
  });
});
