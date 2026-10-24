// =============================================================================
// LINE ENDINGS — every tracked file is LF in the index unless .gitattributes
// says otherwise on purpose
// =============================================================================
// Why: .claude/settings.json and docs/ARCHITECTURE.md sat CRLF-on-every-line
// in the index for weeks (converted 2026-10-24). Nothing noticed because no
// guard reads what git actually stores. The two files that MUST stay CRLF
// (corpus fixtures that reproduce KI #49) are declared `-text` in
// .gitattributes, so "CRLF and not declared" is exactly the drift class.
//
// The judge is `git ls-files --eol`, the one source of truth for what the
// index holds (the `i/` column); working-tree endings (`w/`) are a checkout
// detail and are not judged. A git failure is a FAILED test, never a pass
// (Doctrine #1: a guard that cannot run has checked nothing).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

/**
 * Parse one `git ls-files --eol` row into { index, worktree, attrs, file }.
 * Row shape: `i/<eol> w/<eol> attr/<attrs><TAB><path>`; <eol> is one of
 * lf | crlf | mixed | none | -text (binary); attrs may be empty.
 */
function parseEolRow(row) {
  const m = /^i\/(\S*)\s+w\/(\S*)\s+attr\/(.*?)\t(.+)$/.exec(row);
  if (!m) return null;
  return { index: m[1], worktree: m[2], attrs: m[3].trim(), file: m[4] };
}

/** A row drifts when the INDEX holds CR line endings and no attribute opted in. */
function isDrift(parsed) {
  if (!parsed) return false;
  const cr = parsed.index === 'crlf' || parsed.index === 'mixed';
  const declared = /(^|\s)-text(\s|$)/.test(parsed.attrs) || /eol=crlf/.test(parsed.attrs);
  return cr && !declared;
}

describe('line endings — the index is LF unless .gitattributes opts a file out', () => {
  it('control pair: the parser flags undeclared CRLF and accepts declared CRLF and LF', () => {
    assert.equal(isDrift(parseEolRow('i/crlf w/lf attr/\tdocs/some.md')), true, 'undeclared CRLF must drift');
    assert.equal(isDrift(parseEolRow('i/mixed w/mixed attr/\tsrc/x.js')), true, 'mixed must drift');
    assert.equal(isDrift(parseEolRow('i/crlf w/crlf attr/-text\tfixture/.env.example')), false, '-text opts out');
    assert.equal(isDrift(parseEolRow('i/lf w/lf attr/text eol=lf\ttemplates/ci/a.yml')), false, 'LF never drifts');
    assert.equal(isDrift(parseEolRow('i/-text w/-text attr/\timg.png')), false, 'binary never drifts');
    assert.equal(parseEolRow('not a row'), null);
    // The unparsed-row check below depends on this: a row shape git does not
    // emit today must come back null, never a half-parsed object.
    assert.equal(parseEolRow('i/lf w/lf attr/ no-tab-before-path'), null);
    assert.equal(parseEolRow(''), null);
  });

  it('no tracked file holds CRLF in the index without a .gitattributes declaration', () => {
    let out;
    try {
      out = execFileSync('git', ['ls-files', '--eol', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    } catch (err) {
      assert.fail(`git ls-files --eol could not run, so nothing was checked: ${err.message}`);
    }
    const rows = out.split('\0').filter(Boolean);
    assert.ok(rows.length > 100, `expected a real listing, got ${rows.length} rows`);
    // Every row must parse. A row the parser cannot read would otherwise be
    // dropped silently, and a change in git's output format could turn this
    // guard green while it judged nothing (PR 6954's review).
    const unparsed = rows.filter((row) => parseEolRow(row) === null);
    assert.deepEqual(unparsed, [], `rows the parser could not read (git output format changed?):\n  ${unparsed.join('\n  ')}`);
    const drift = rows.map(parseEolRow).filter(isDrift).map((r) => `${r.file} (i/${r.index})`);
    assert.deepEqual(drift, [], `CRLF in the index without a -text / eol=crlf attribute:\n  ${drift.join('\n  ')}\nConvert to LF, or declare the file in .gitattributes with the reason.`);
  });

  it('the deliberate CRLF fixtures are still declared, so the guard above is not trivially green', () => {
    const attrs = require('node:fs').readFileSync(path.join(ROOT, '.gitattributes'), 'utf8');
    assert.match(attrs, /^reliability-corpus\/\*\*\/\.env\.example -text$/m);
  });
});
