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

describe('crossFileTaint — fail closed: another sink-like key on the line keeps the whole line', () => {
  const CONST = '<div dangerouslySetInnerHTML={{ __html: READY_STYLES }} />';
  it('a quoted "__html" key beside a bare constant prop still fires', async () => {
    assert.deepStrictEqual(await sinks(page(`${CONST}<p dangerouslySetInnerHTML={{ "__html": html }} />`)), ['taint:sink:dom-inject']);
  });
  it('a computed ["__html"] key beside a bare constant prop still fires', async () => {
    assert.deepStrictEqual(await sinks(page(`${CONST}<p dangerouslySetInnerHTML={{ ["__html"]: html }} />`)), ['taint:sink:dom-inject']);
  });
  it('el.innerHTML = html on the same line as a bare constant prop still fires', async () => {
    assert.deepStrictEqual(await sinks(page(`${CONST}{void (el.innerHTML = html)}`)), ['taint:sink:dom-inject']);
  });
  it('the original guard case stays quiet', async () => {
    assert.deepStrictEqual(await sinks(page('{state === "ready" && <style dangerouslySetInnerHTML={{ __html: READY_STYLES }} />}')), []);
  });
  it('more than 16 props on one line keeps the whole line', async () => {
    const many = Array.from({ length: 17 }, () => CONST).join('') + `{state && ${CONST}}`;
    assert.deepStrictEqual(await sinks(page(many)), ['taint:sink:dom-inject']);
  });
});

describe('crossFileTaint — a deeply nested __html line costs linear time', () => {
  it('4x the nesting costs under 8x the CPU', async () => {
    const { assertNotSuperlinear } = require('./helpers/bounded-work');
    const roots = [];
    const makeWork = (n) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-taint-domlin-'));
      roots.push(root);
      fs.mkdirSync(path.join(root, 'src'));
      const line = `const v = <i dangerouslySetInnerHTML ${'__html: ('.repeat(n)}${')'.repeat(n)},`;
      fs.writeFileSync(path.join(root, 'src/app.js'), `const html = req.query.html;\n${line}\n`);
      return async () => { await new CrossFileTaint().run({ addCheck() {} }, { projectRoot: root }); };
    };
    try {
      await assertNotSuperlinear(assert, 'dom-inject __html nesting', makeWork, { sizes: [3000, 12000], maxEscalation: 1 });
    } finally { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); }
  });
});

describe('crossFileTaint — fail closed: a generic argument does not cut the __html value short', () => {
  it('conv<A, B>(html), guarded and unguarded, and new Map<string, string>().get(html)', async () => {
    assert.deepStrictEqual(await sinks(page('<div dangerouslySetInnerHTML={{ __html: conv<A, B>(html) }} />')), ['taint:sink:dom-inject']);
    assert.deepStrictEqual(await sinks(page('{state && <div dangerouslySetInnerHTML={{ __html: conv<string, number>(html) }} />}')), ['taint:sink:dom-inject']);
    assert.deepStrictEqual(await sinks(page('{s && <div dangerouslySetInnerHTML={{ __html: new Map<string, string>().get(html) }} />}')), ['taint:sink:dom-inject']);
  });
  it('a constant value followed by another property stays quiet under a guard', async () => {
    assert.deepStrictEqual(await sinks(page('{state && <div dangerouslySetInnerHTML={{ __html: READY_STYLES, }} />}')), []);
  });
});

describe('crossFileTaint — fail closed: a second sink with no __html of its own keeps the line', () => {
  const I = '<i dangerouslySetInnerHTML={{ __html: READY_STYLES }} />';
  const withObj = (body) => `export default function P(req) {\n  const state = req.query.state;\n  const html = req.query.html;\n  const o = { __html: html };\n  const READY_STYLES = '.a{}';\n  return (<div>\n${body}\n</div>);\n}\n`;
  const fires = async (body) => assert.deepStrictEqual(await sinks(withObj(body)), ['taint:sink:dom-inject'], body);
  it('an object variable, in either order', async () => {
    await fires(`{s ? ${I} : <b dangerouslySetInnerHTML={o} />}`);
    await fires(`{s ? <b dangerouslySetInnerHTML={o} /> : ${I}}`);
  });
  it('a call or the value itself as the prop', async () => {
    await fires(`{s ? ${I} : <b dangerouslySetInnerHTML={mk(html)} />}`);
    await fires(`{s ? ${I} : <b dangerouslySetInnerHTML={html} />}`);
  });
  it('spread, createElement and assignment beside a constant bare __html', async () => {
    await fires(`${I}<b {...{dangerouslySetInnerHTML: html}} />`);
    await fires(`${I}{React.createElement("div", {dangerouslySetInnerHTML: html})}`);
    await fires(`${I}{void (el.dangerouslySetInnerHTML = html)}`);
  });
});
