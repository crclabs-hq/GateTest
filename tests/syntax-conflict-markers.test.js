'use strict';
// syntax:conflict-marker. Shape taken from a real defect (issue 21430, item 6):
// merges kept both sides of conflicts in a status document. A finding needs a
// COMPLETE ORDERED block (opener, optional base, separator, closer). ERROR where
// a marker line cannot be content (JSON, lockfiles, JS/TS/Python code position,
// YAML); WARNING in Markdown and any other source type; QUIET for prose,
// fixtures and anything inside an obvious multi-line literal.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SyntaxModule = require('../src/modules/syntax');
const { findConflictMarkers } = require('../src/modules/syntax-conflict-markers');

const O = '<<<<<<<', C = '>>>>>>>', E = '=======';
const blk = `${O} HEAD\nours\n${E}\ntheirs\n${C} feature\n`;
const ind = (s, n) => s.split('\n').map((l) => (l ? ' '.repeat(n) + l : l)).join('\n');
const sev = (rel, text) => findConflictMarkers(text, rel).map((b) => `${b.line}:${b.severity}`);

describe('conflict markers: FIRES at error', () => {
  const cases = {
    'a.json': `{\n${O} HEAD\n"a":1\n${E}\n"a":2\n${C} b\n}\n`,
    'package-lock.json': `${blk}`,
    'yarn.lock': blk.replace(/\n/g, '\r\n'),
    'Cargo.lock': blk,
    'go.sum': blk,
    'pnpm-lock.yaml': blk,
    'a.ts': `var a = 1;\n${blk}var b = 2;\n`,
    'a.mts': `${blk}`,
    'a.py': `x = 1\n${blk}`,
    'a.yml': `a: 1\n${blk}`,
  };
  for (const [rel, text] of Object.entries(cases)) {
    it(rel, () => assert.deepStrictEqual(sev(rel, text).map((s) => s.split(':')[1]), ['error'], rel));
  }
  it('one finding per block, at the opener, naming separator and closer', () => {
    const [b] = findConflictMarkers(`pre\n${blk}`, 'S.md');
    assert.strictEqual(b.line, 2);
    assert.strictEqual(b.sepLine, 4);
    assert.strictEqual(b.closeLine, 6);
  });
  it('diff3 block with a base section, one finding', () => {
    const t = `${O} HEAD\na\n||||||| base\nb\n${E}\nc\n${C} topic\n`;
    const [b] = findConflictMarkers(t, 'x.json');
    assert.strictEqual(findConflictMarkers(t, 'x.json').length, 1);
    assert.strictEqual(b.baseLine, 3);
  });
  it('a block at the end of a file with no trailing newline', () => {
    assert.deepStrictEqual(sev('x.json', `{}\n${blk.trimEnd()}`), ['2:error']);
  });
  it('markers of size 8 and 10 when opener, separator and closer agree', () => {
    assert.deepStrictEqual(sev('a.json', '<<<<<<<< HEAD\nA\n========\nB\n>>>>>>>> br\n'), ['1:error']);
    assert.deepStrictEqual(sev('a.json', '<<<<<<<<<< HEAD\nA\n==========\nB\n>>>>>>>>>> br\n'), ['1:error']);
  });
  it('a BOM on line 1', () => assert.deepStrictEqual(sev('a.json', '﻿' + blk), ['1:error']));
  it('two blocks give two findings', () => {
    assert.deepStrictEqual(sev('a.json', `${blk}mid\n${blk}`), ['1:error', '7:error']);
  });
  it('an opener in Markdown after a closed fence is a warning', () => {
    assert.deepStrictEqual(sev('R.md', '```\nfenced\n```\n\n' + blk), ['5:warning']);
  });
  it('Markdown never blocks: MDX literals, Liquid raw, Hugo shortcodes, list-item fences are at most a warning', () => {
    const docs = {
      'a.mdx': 'export const x = `\n' + blk + '`;\n',
      'b.mdx': '<CodeBlock code={`\n' + blk + '`} />\n',
      'c.md': '{% raw %}\n' + blk + '{% endraw %}\n',
      'd.md': '{% highlight diff %}\n' + blk + '{% endhighlight %}\n',
      'e.md': '{{< highlight diff >}}\n' + blk + '{{< /highlight >}}\n',
      'f.md': '- step\n  ```\n' + blk + '  ```\n',
      'S.md': `intro\n${blk}end\n`,
    };
    for (const [rel, text] of Object.entries(docs)) {
      for (const s of sev(rel, text)) assert.match(s, /:warning$/, `${rel} ${s}`);
    }
  });
});

describe('conflict markers: FIRES at warning in other source types', () => {
  for (const rel of ['a.go', 'a.sh', 'a.rb', 'a.rs', 'a.java', 'a.css', 'Makefile', 'a.c', 'a.html']) {
    it(rel, () => assert.deepStrictEqual(sev(rel, `x\n${blk}y\n`), ['2:warning'], rel));
  }
  it('a Go block after a closed raw string', () => {
    assert.deepStrictEqual(sev('a.go', 'var s = `a`\n' + blk), ['2:warning']);
  });
});

describe('conflict markers: QUIET by shape (an incomplete block never fires)', () => {
  const quiet = (rel, text) => assert.deepStrictEqual(sev(rel, text), [], rel);
  it('a lone opener, a lone closer, a lone separator, a one-line ruler', () => {
    quiet('a.json', `${O} HEAD\nx\n`);
    quiet('a.md', `${C} nested quote text\n`);
    quiet('a.mbox', `From a\n${C} text here\n${C} more\n`);
    quiet('a.md', 'Title\n=======\n');
    quiet('a.txt', `${O} ${C}\n`);
    quiet('a.sh', `cat ${O} "x"\n`);
    quiet('a.md', `${O}\nfoo\n${E}\n${C}\n`);
    quiet('a.c', 'a<b<c<d<e<f<g<h\n>>>>>>> x;\n');
  });
  it('wrong order, mixed sizes, missing separator, other tools styles', () => {
    quiet('a.json', `${C} b\n${E}\n${O} HEAD\n`);
    quiet('a.json', `${O} HEAD\nA\n========\nB\n${C} b\n`);
    quiet('a.json', `${O} HEAD\nA\n${C} b\n`);
    quiet('a.md', `${O} Conflict 1 of 1\n%%%%%%% diff from base\n+++++++ side\n${C} Conflict 1 of 1 ends\n`);
  });
});

describe('conflict markers: QUIET by path and type', () => {
  const quiet = (files) => { for (const [rel, text] of Object.entries(files)) assert.deepStrictEqual(sev(rel, text), [], rel); };
  it('prose and mail formats', () => quiet({
    'a.txt': `How to resolve\n\n${blk}\nthen edit.\n`, 'LICENSE.txt': blk, 'a.org': `#+begin_src text\n${blk}#+end_src\n`,
    'a.tex': `\\begin{verbatim}\n${blk}\\end{verbatim}\n`, 'a.adoc': `----\n${blk}----\n`,
    'a.rst': `Example::\n\n${ind(blk, 4)}\nEnd\n`, 'a.rtf': blk, 'a.mbox': blk, 'a.eml': blk, 'a.log': blk,
  }));
  it('fixtures, snapshots, goldens, samples, backups', () => quiet({
    'a.fixture': blk, 'a.snap': 'exports[`x`] = `\n' + blk + '`;\n', 'a.golden': blk, 'a.sample': blk,
    'a.orig': blk, 'a.rej': blk, 'testdata/a.go': blk, 'pkg/fixtures/x.json': blk, 'src/__fixtures__/x.ts': blk,
    'src/__snapshots__/x.js': blk, 'snapshots/x.md': blk, 'golden/x.yml': blk, '.gitattributes': blk,
    'a.diff': blk, 'a.patch': blk, 'x': '+<<<<<<< HEAD\n+ours\n+=======\n+theirs\n+>>>>>>> b\n',
  }));
  it('.orig and .rej are merge leftovers by definition: quiet', () => quiet({ 'a.json.orig': blk, 'a.rej': blk }));
  it('segments, not substrings: "contestdata" is a real directory', () => {
    assert.deepStrictEqual(sev('contestdata/a.json', blk), ['1:error']);
    assert.deepStrictEqual(sev('my.fixtures/a.json', blk), ['1:error']);
  });
  it('Markdown: fences, indented code, blockquotes, <pre>, unclosed fence', () => quiet({
    'a01.md': 'Intro\n\n' + ind(blk, 4) + '\nend\n', 'a02.md': 'x\n\n````\n' + blk + '````\n',
    'a03.md': 'x\n\n~~~\n' + blk + '~~~\n', 'a04.md': '- item\n\n  ```\n' + ind(blk, 2) + '  ```\n',
    'a05.md': '<pre>\n' + blk + '</pre>\n', 'a06.md': blk.split('\n').map((l) => (l ? '> ' + l : l)).join('\n'),
    'a44.md': '```\nunclosed\n' + blk, 'a43.html': '<pre>\n' + blk + '</pre>\n',
  }));
  it('literals in languages the masker does not know', () => quiet({
    'a.go': 'package x\nvar s = `\n' + blk + '`\n', 'a.rs': 'fn m(){ let s = r#"\n' + blk + '"#; }\n',
    'a.rb': 'puts <<~EOS\n' + blk + 'EOS\n', 'a.sh': 'cat <<EOF\n' + blk + 'EOF\n', 'b.sh': "cat <<'EOF'\n" + blk + 'EOF\n',
    'c.sh': 'cat <<-EOF\n' + blk + '\tEOF\n', 'a.pl': 'print <<"E";\n' + blk + 'E\n',
    'a.php': "<?php\n$x = <<<'EOT'\n" + blk + 'EOT;\n', 'a.toml': 's = """\n' + blk + '"""\n',
    'a.java': 'String s = """\n' + blk + '""";\n', 'a.kt': 'val s = """\n' + blk + '"""\n',
    'a.swift': 'let s = """\n' + blk + '"""\n', 'a.cs': 'var s = @"\n' + blk + '";\n',
    'a.lua': 'local s = [[\n' + blk + ']]\n', 'a.nix': "x = ''\n" + blk + "'';\n",
    'a.c': '/*\n' + blk + '*/\nint x;\n', 'a.erb': '<%# \n' + blk + '%>\n', 'a.html': '<!--\n' + blk + '-->\n',
  }));
  it('literals the masker and JSON know', () => quiet({
    'a.py': 's = """\n' + blk + '"""\n', 'a.js': 'const s = `\n' + blk + '`;\n', 'a.ts': '/*\n' + blk + '*/\n',
    'a.json': JSON.stringify({ m: blk }) + '\n', 'a.yml': 'msg: |\n' + ind(blk, 2), 'a.ipynb': JSON.stringify({ a: blk }),
  }));
  it('a literal that never closes is not a literal: the block still warns', () => {
    assert.deepStrictEqual(sev('a.go', 'var s = `\n' + blk), ['2:warning']);
    assert.deepStrictEqual(sev('a.sh', 'ls /*\n' + blk), ['2:warning']);
  });
  it('binary content', () => quiet({ 'b.bin': '\u0000\u0000\n' + blk }));
});

describe('conflict markers: configuration that happens to end in .txt', () => {
  const names = ['requirements.txt', 'requirements-dev.txt', 'dev-requirements.txt', 'requirements/base.txt',
    'constraints.txt', 'constraints-py39.txt', 'CMakeLists.txt', 'robots.txt', 'versions.txt', 'packages.txt'];
  for (const rel of names) it(`${rel}: a complete block warns`, () => assert.deepStrictEqual(sev(rel, `a==1\n${blk}`), ['2:warning'], rel));
  it('other .txt stays quiet', () => {
    for (const rel of ['notes.txt', 'LICENSE.txt', 'CHANGELOG.txt', 'docs/howto.txt']) assert.deepStrictEqual(sev(rel, blk), [], rel);
  });
  it('go.mod, Dockerfile, Makefile, .env, Brewfile keep the warning tier', () => {
    for (const rel of ['go.mod', 'Dockerfile', 'Makefile', '.env', 'Brewfile']) assert.deepStrictEqual(sev(rel, `x\n${blk}`), ['2:warning'], rel);
  });
});

describe('conflict markers: ordering', () => {
  it('a separator before an opener does not start or complete anything', () => {
    assert.deepStrictEqual(sev('a.json', `${E}\n${blk}`), ['2:error']);
  });
  it('a separator and closer with no opener are quiet', () => assert.deepStrictEqual(sev('a.json', `${E}\n${C} b\n`), []));
  it('two separators in one block are not a complete block', () => {
    assert.deepStrictEqual(sev('a.json', `${O} a\n${E}\n${E}\n${C} b\n`), []);
  });
  it('a closer before the separator is not a block', () => assert.deepStrictEqual(sev('a.json', `${O} a\n${C} b\n${E}\n`), []));
  it('a second opener restarts: only the inner complete block is reported', () => {
    assert.deepStrictEqual(sev('a.json', `${O} a\n${O} b\nx\n${E}\ny\n${C} b\n`), ['2:error']);
  });
});

describe('conflict markers: Markdown comment', () => {
  it('a complete block inside an HTML comment is quiet; after the comment it fires', () => {
    assert.deepStrictEqual(sev('a.md', `<!--\n${blk}-->\n`), []);
    assert.deepStrictEqual(sev('a.md', `<!--\nnote\n-->\n${blk}`), ['4:warning']);
    assert.deepStrictEqual(sev('a.md', `<!--\nnever closed\n${blk}`), ['3:warning']);
  });
});

describe('conflict markers: cost (decided before and without reading)', () => {
  it('binary types and quiet paths are never read; a candidate-free file is not decoded', () => {
    const { shouldRead } = require('../src/modules/syntax-conflict-markers');
    for (const rel of ['a.png', 'x.woff2', 'lib.so', 'a.pyc', 'testdata/a.go', 'notes.txt', 'a.diff', 'a.orig']) assert.strictEqual(shouldRead(rel), false, rel);
    for (const rel of ['a.json', 'requirements.txt', 'a.go', 'yarn.lock', 'Makefile']) assert.strictEqual(shouldRead(rel), true, rel);
  });
  it('a conflict past the first 64 KB of a large file is still found', async () => {
    const root = makeTempDir('gt-cm-');
    fs.writeFileSync(path.join(root, 'big.json'), '{\n' + '"k": 1,\n'.repeat(30000) + blk);
    const checks = [];
    await new SyntaxModule().run({ addCheck(n, p, d = {}) { checks.push({ name: n, ...d }); } }, { projectRoot: root });
    assert.ok(checks.some((c) => c.name.startsWith('syntax:conflict-marker:big.json:')));
  });
});

describe('conflict markers: through the syntax module', () => {
  async function runIn(files, cfg) {
    const root = makeTempDir('gt-cm-');
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    const checks = [];
    const result = { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
    const mod = new SyntaxModule();
    if (cfg.limits) mod._scanLimits = new (require('../src/core/scan-limits').ScanLimits)({ projectRoot: root, maxFileSize: cfg.limits });
    await mod.run(result, { projectRoot: root });
    return checks;
  }
  it('id style and severities; clean files stay quiet', async () => {
    const c = (await runIn({ 'S.json': `${blk}`, 'S.md': `# S\n${blk}`, 'x.go': `package x\n${blk}`, 'ok.md': 'Title\n=======\n' }, {}))
      .filter((k) => k.name.startsWith('syntax:conflict-marker:'));
    assert.deepStrictEqual(c.map((k) => `${k.name} ${k.severity}`), ['syntax:conflict-marker:S.json:1 error', 'syntax:conflict-marker:S.md:2 warning', 'syntax:conflict-marker:x.go:2 warning']);
    assert.ok(c.every((k) => k.passed === false));
  });
});

describe('conflict markers: candidate scan across chunk seams', () => {
  it('a marker split by the 64 KB chunk boundary is found', async () => {
    for (const offset of [0, 3, 6]) {
      const root = makeTempDir('gt-cm-seam-');
      const pad = '"k": 1,\n';
      let head = '{\n';
      while (head.length + pad.length < 65536 - offset) head += pad;
      head += ' '.repeat(65536 - offset - head.length - 1) + '\n';
      fs.writeFileSync(path.join(root, 'a.json'), head + blk);
      const checks = [];
      await new SyntaxModule().run({ addCheck(n, p, d = {}) { checks.push({ name: n, ...d }); } }, { projectRoot: root });
      assert.ok(checks.some((c) => c.name.startsWith('syntax:conflict-marker:a.json:')), `offset ${offset}`);
    }
  });
});
