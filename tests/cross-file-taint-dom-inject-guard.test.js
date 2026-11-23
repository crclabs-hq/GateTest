// crossFileTaint control pair (2026-11-24, Merjax ccantynz/gatetest#27238).
// `{state === "ready" && <style dangerouslySetInnerHTML={{ __html: READY_STYLES }} />}`
// fired taint:sink:dom-inject: `state` (request-derived) only guards the element
// and is compared to a literal. Only the expression assigned to `__html` is the
// sink's argument.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CrossFileTaint = require('../src/modules/cross-file-taint.js');

async function sinks(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-taint-domguard-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/app.js'), src);
    const checks = [];
    await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.rule.split(':').slice(0, 3).join(':'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const page = (body) => `export default function P(req) {\n  const state = req.query.state;\n  const html = req.query.html;\n  const READY_STYLES = '.a{}';\n  return (<div>\n${body}\n</div>);\n}\n`;

describe('crossFileTaint — a guard identifier on the line is not the __html value', () => {
  it('the reported line stays quiet', async () => {
    assert.deepStrictEqual(await sinks(page('{state === "ready" && <style dangerouslySetInnerHTML={{ __html: READY_STYLES }} />}')), []);
  });
  it('variants: bare guard, template of a constant, a tainted sibling prop', async () => {
    assert.deepStrictEqual(await sinks(page('{state && <style dangerouslySetInnerHTML={{ __html: READY_STYLES }} />}')), []);
    assert.deepStrictEqual(await sinks(page('{state && <style dangerouslySetInnerHTML={{ __html: `${READY_STYLES}` }} />}')), []);
    assert.deepStrictEqual(await sinks(page('{state && <style dangerouslySetInnerHTML={{ __html: READY_STYLES }} data-x={state} />}')), []);
  });
  it('the unguarded constant stays quiet', async () => {
    assert.deepStrictEqual(await sinks(page('<style dangerouslySetInnerHTML={{ __html: READY_STYLES }} />')), []);
  });
});

describe('crossFileTaint — a tainted __html value still fires', () => {
  it('unguarded and guarded tainted identifier', async () => {
    assert.deepStrictEqual(await sinks(page('<div dangerouslySetInnerHTML={{ __html: html }} />')), ['taint:sink:dom-inject']);
    assert.deepStrictEqual(await sinks(page('{x && <div dangerouslySetInnerHTML={{ __html: html }} />}')), ['taint:sink:dom-inject']);
    assert.deepStrictEqual(await sinks(page('{state === "ready" && <div dangerouslySetInnerHTML={{ __html: state }} />}')), ['taint:sink:dom-inject']);
  });
  it('a tainted value interpolated or called inside the __html expression', async () => {
    assert.deepStrictEqual(await sinks(page('{ok && <div dangerouslySetInnerHTML={{ __html: `<b>${html}</b>` }} />}')), ['taint:sink:dom-inject']);
    assert.deepStrictEqual(await sinks(page('{ok && <div dangerouslySetInnerHTML={{ __html: wrap(html, 1) }} />}')), ['taint:sink:dom-inject']);
  });
  it('two props on one line, constant first and tainted second', async () => {
    assert.deepStrictEqual(await sinks(page('<div dangerouslySetInnerHTML={{ __html: READY_STYLES }} /><p dangerouslySetInnerHTML={{ __html: html }} />')), ['taint:sink:dom-inject']);
  });
  it('three props on one line, the tainted one last', async () => {
    assert.deepStrictEqual(await sinks(page('<a dangerouslySetInnerHTML={{ __html: READY_STYLES }} /><b dangerouslySetInnerHTML={{ __html: READY_STYLES }} /><i dangerouslySetInnerHTML={{ __html: html }} />')), ['taint:sink:dom-inject']);
  });
});

describe('crossFileTaint — several constant __html props on one line stay quiet', () => {
  it('two constant props, with a tainted guard', async () => {
    assert.deepStrictEqual(await sinks(page('{state && <><a dangerouslySetInnerHTML={{ __html: READY_STYLES }} /><b dangerouslySetInnerHTML={{ __html: READY_STYLES }} /></>}')), []);
  });
});
