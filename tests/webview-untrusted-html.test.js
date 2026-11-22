'use strict';
// react-native-webview: untrusted HTML with an origin whitelist that bypasses
// the navigation handler (R1), and a handler with no user-gesture check (R2).
// Every case is written as a real file and driven through the module.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');

function scan(rel, body) {
  const root = makeTempDir('gt-webview-');
  try {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
    const checks = [];
    new SecurityModule()._checkWebViewHtml(root, { addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } });
    return checks.filter((c) => !c.passed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const ids = (body, rel = 'app/Mail.tsx') => scan(rel, body).map((c) => c.name.split(':')[1]).sort();
const R1 = 'webview-whitelist-bypasses-handler';
const R2 = 'webview-navigation-without-gesture';
const IMPORT = 'import { WebView } from "react-native-webview";\n';
const view = (props) => `${IMPORT}export function V({ html }) {\n  return (\n    <WebView\n${props}\n    />\n  );\n}\n`;
const H = 'onShouldStartLoadWithRequest={(r) => { if (r.url.startsWith("http")) { Linking.openURL(r.url); return false; } return true; }}';

// control-pair: security:webview-whitelist-bypasses-handler
// control-pair: security:webview-navigation-without-gesture
describe('the reported shape (first control pair)', () => {
  const handler = (body, wl, extra = '') => `import WebView from "react-native-webview";
import { useCallback } from "react";
const OPENABLE = /^(https?:|mailto:)/i;
export function Body({ document }: { document: string }) {
  const handleNavigation = useCallback((request: ShouldStartLoadRequest): boolean => {
${body}
  }, []);
  return (
    <WebView source={{ html: document, baseUrl: "about:blank" }} originWhitelist={${wl}} javaScriptEnabled={false}
      onShouldStartLoadWithRequest={handleNavigation} />
  );
}
`;
  const bad = '    if (request.url === "about:blank") return true;\n    if (OPENABLE.test(request.url)) {\n      void Linking.openURL(request.url).catch((): void => {});\n    }\n    return false;';
  const good = '    if (request.url === "about:blank" && request.navigationType !== "click") return true;\n    if (request.navigationType !== "click") return false;\n    if (OPENABLE.test(request.url)) { void Linking.openURL(request.url).catch((): void => {}); }\n    return false;';
  it('FIRES both rules: whitelist about:blank, handler never reads navigationType', () => {
    assert.deepStrictEqual(ids(handler(bad, '["about:blank"]')), [R1, R2].sort());
  });
  it('QUIET both: whitelist "*" and a click-gated handler', () => {
    assert.deepStrictEqual(ids(handler(good, '["*"]')), []);
  });
});

describe('R1 fires', () => {
  it('TSX single-quoted whitelist, html from a prop', () => {
    assert.ok(ids(view(`source={{ html }} originWhitelist={['about:blank']} ${H}`)).includes(R1));
  });
  it('JSX file, multi-line props, https-only whitelist', () => {
    const f = scan('app/Mail.jsx', view(`      source={{\n        html: html,\n      }}\n      originWhitelist={[\n        "https://example.com",\n      ]}\n      ${H}`));
    assert.ok(f.some((c) => c.name.includes(R1)));
    assert.ok(f.find((c) => c.name.includes(R1)).line > 4);
  });
  it('html from state, from a template with ${}, and from a call', () => {
    for (const src of ['const [h] = useState("");\n  const s = { html: h };', 'const s = { html: `<p>${html}</p>` };', 'const s = { html: render(html) };']) {
      const body = `${IMPORT}export function V({ html }) {\n  ${src}\n  return <WebView source={s} originWhitelist={["about:blank"]} ${H} />;\n}\n`;
      assert.ok(ids(body).includes(R1), src);
    }
    assert.ok(ids(view(`source={{ html: \`<b>\${html}</b>\` }} originWhitelist={["about:blank"]} ${H}`)).includes(R1));
  });
  it('aliased and default and namespace imports', () => {
    const props = `source={{ html }} originWhitelist={["about:blank"]} ${H}`;
    assert.ok(ids(`import { WebView as RNWebView } from "react-native-webview";\nexport const V = ({ html }) => <RNWebView ${props} />;\n`).includes(R1));
    assert.ok(ids(`import Web from "react-native-webview";\nexport const V = ({ html }) => <Web ${props} />;\n`).includes(R1));
    assert.ok(ids(`import * as RN from "react-native-webview";\nexport const V = ({ html }) => <RN.WebView ${props} />;\n`).includes(R1));
    assert.ok(ids(`const { WebView } = require("react-native-webview");\nexport const V = ({ html }) => <WebView ${props} />;\n`).includes(R1));
  });
});

describe('R1 stays quiet', () => {
  it('whitelist "*" with a handler', () => {
    assert.ok(!ids(view(`source={{ html }} originWhitelist={["*"]} ${H}`)).includes(R1));
  });
  it('no handler at all (different issue)', () => {
    assert.deepStrictEqual(ids(view('source={{ html }} originWhitelist={["about:blank"]}')), []);
  });
  it('constant html, and a uri source', () => {
    assert.deepStrictEqual(ids(view(`source={{ html: "<p>static</p>" }} originWhitelist={["about:blank"]} ${H}`)), []);
    assert.deepStrictEqual(ids(view(`source={{ html: \`<p>static</p>\` }} originWhitelist={["about:blank"]} ${H}`)), []);
    assert.deepStrictEqual(ids(view(`source={{ uri: "https://example.com" }} originWhitelist={["about:blank"]} ${H}`)), []);
  });
  it('unresolvable source, non-literal whitelist, absent whitelist: not judged', () => {
    assert.deepStrictEqual(ids(view(`source={props.source} originWhitelist={["about:blank"]} ${H}`)), []);
    assert.ok(!ids(view(`source={{ html }} originWhitelist={WL} ${H}`)).includes(R1));
    assert.ok(!ids(view(`source={{ html }} ${H}`)).includes(R1));
  });
  it('a WebView from another package or a local component', () => {
    const props = `source={{ html }} originWhitelist={["about:blank"]} ${H}`;
    assert.deepStrictEqual(ids(`import { WebView } from "./WebView";\nexport const V = ({ html }) => <WebView ${props} />;\n`), []);
    assert.deepStrictEqual(ids(`import { WebView } from "react-native-webview-fork";\nexport const V = ({ html }) => <WebView ${props} />;\n`), []);
  });
  it('an iframe, a comment, a string, a markdown file', () => {
    assert.deepStrictEqual(ids(`import "react-native-webview";\nexport const V = ({ html }) => <iframe srcDoc={html} />;\n`), []);
    assert.deepStrictEqual(ids(`// import { WebView } from "react-native-webview";\n// <WebView source={{ html }} originWhitelist={["a"]} ${H} />\nconst s = "<WebView source={{ html }} />";\n`), []);
    assert.deepStrictEqual(ids(view(`source={{ html }} originWhitelist={["about:blank"]} ${H}`), 'docs/Mail.md'), []);
  });
  it('a reviewed line carries gatetest-pattern-ok', () => {
    assert.ok(!ids(view(`// gatetest-pattern-ok\n      originWhitelist={["about:blank"]}\n      source={{ html }} ${H}`)).includes(R1));
  });
});

describe('R2', () => {
  it('fires: inline handler without navigationType (no whitelist needed)', () => {
    assert.deepStrictEqual(ids(view(`source={{ html }} originWhitelist={["*"]} ${H}`)), [R2]);
  });
  it('fires: named handler, function declaration and const arrow', () => {
    const fn = 'function onNav(req) { if (req.url.startsWith("http")) { Linking.openURL(req.url); return false; } return true; }';
    const arrow = 'const onNav = (req) => { if (req.url.startsWith("http")) { Linking.openURL(req.url); return false; } return true; };';
    for (const d of [fn, arrow]) {
      assert.deepStrictEqual(ids(`${IMPORT}${d}\nexport const V = ({ html }) => <WebView source={{ html }} originWhitelist={["*"]} onShouldStartLoadWithRequest={onNav} />;\n`), [R2], d);
    }
  });
  it('quiet: navigationType read, plain or destructured', () => {
    const a = 'onShouldStartLoadWithRequest={(request) => { if (request.navigationType === "click") { Linking.openURL(request.url); } return false; }}';
    const b = 'onShouldStartLoadWithRequest={({ url, navigationType }) => { if (navigationType === "click" && /^https?:/.test(url)) Linking.openURL(url); return false; }}';
    assert.deepStrictEqual(ids(view(`source={{ html }} originWhitelist={["*"]} ${a}`)), []);
    assert.deepStrictEqual(ids(view(`source={{ html }} originWhitelist={["*"]} ${b}`)), []);
  });
  it('quiet: the fixed shape, constant html, a handler that only returns false', () => {
    assert.deepStrictEqual(ids(view(`source={{ html: "<p>x</p>" }} originWhitelist={["*"]} ${H}`)), []);
    assert.deepStrictEqual(ids(view('source={{ html }} originWhitelist={["*"]} onShouldStartLoadWithRequest={() => false}')), []);
  });
  it('not checked (quiet): a handler imported from another file, or given the whole request', () => {
    const imp = `${IMPORT}import { onNav } from "./nav";\nexport const V = ({ html }) => <WebView source={{ html }} originWhitelist={["*"]} onShouldStartLoadWithRequest={onNav} />;\n`;
    assert.deepStrictEqual(ids(imp), []);
    const del = `${IMPORT}const onNav = (req) => shouldOpen(req);\nexport const V = ({ html }) => <WebView source={{ html }} originWhitelist={["*"]} onShouldStartLoadWithRequest={onNav} />;\n`;
    assert.deepStrictEqual(ids(del), []);
  });
});

describe('handler resolution sees through wrappers', () => {
  const use = (d) => `${IMPORT}${d}\nexport const V = ({ html }) => <WebView source={{ html }} originWhitelist={["*"]} onShouldStartLoadWithRequest={onNav} />;\n`;
  it('useMemo(() => fn) and a typed const fire; their gated twins stay quiet', () => {
    assert.deepStrictEqual(ids(use('const onNav = useMemo(() => (r) => { Linking.openURL(r.url); return true; }, []);')), [R2]);
    assert.deepStrictEqual(ids(use('const onNav: (r: Req) => boolean = (r) => { Linking.openURL(r.url); return true; };')), [R2]);
    assert.deepStrictEqual(ids(use('const onNav = useMemo(() => (r) => r.navigationType === "click", []);')), []);
  });
});

describe('imports before the WebView import do not hide it', () => {
  it('a default import after other imports still binds the tag (found on a real app file)', () => {
    const body = 'import React from "react";\nimport { Linking } from "react-native";\nimport WebView from "react-native-webview";\nexport const V = ({ html }) => <WebView source={{ html }} originWhitelist={["*"]} onShouldStartLoadWithRequest={(r) => { if (r.url === "about:blank") return true; Linking.openURL(r.url); return false; }} />;\n';
    assert.deepStrictEqual(ids(body), [R2]);
  });
});

describe('recall: casts, satisfies and generic tags (review of a8fbd689)', () => {
  const nav = (decl) => `${IMPORT}${decl}\nexport const V = ({ html }) => <WebView source={{ html }} originWhitelist={["*"]} onShouldStartLoadWithRequest={onNav} />;\n`;
  it('R2 sees through `satisfies` and `as` on the handler; the gated twins stay quiet', () => {
    assert.deepStrictEqual(ids(nav('const onNav = ((r) => { Linking.openURL(r.url); return true; }) satisfies Handler;')), [R2]);
    assert.deepStrictEqual(ids(nav('const onNav = ((r) => { Linking.openURL(r.url); return true; }) as Handler;')), [R2]);
    assert.deepStrictEqual(ids(nav('const onNav = ((r) => { if (r.navigationType === "click") Linking.openURL(r.url); return false; }) satisfies Handler;')), []);
    assert.deepStrictEqual(ids(nav('const onNav = ((r) => r.navigationType === "click") as Handler;')), []);
  });
  it('both rules see a generic tag <WebView<Props> ...>', () => {
    const body = `${IMPORT}export const V = ({ html }) => <WebView<Props> source={{ html }} originWhitelist={["about:blank"]} ${H} />;\n`;
    assert.deepStrictEqual(ids(body), [R1, R2].sort());
    const quiet = `${IMPORT}export const V = ({ html }) => <WebView<Props> source={{ html }} originWhitelist={["*"]} onShouldStartLoadWithRequest={(r) => r.navigationType === "click"} />;\n`;
    assert.deepStrictEqual(ids(quiet), []);
  });
});

describe('quiet in non-source and fixture paths', () => {
  const body = view(`source={{ html }} originWhitelist={["about:blank"]} ${H}`);
  it('.md, .txt and a tests/fixtures path', () => {
    assert.deepStrictEqual(ids(body, 'docs/Mail.md'), []);
    assert.deepStrictEqual(ids(body, 'notes/Mail.txt'), []);
    assert.deepStrictEqual(ids(body, 'tests/fixtures/app/Mail.tsx'), []);
  });
  it('POSITIVE CONTROL: the same body in app/ fires, so the three silences are the path rules', () => {
    assert.ok(ids(body, 'app/Mail.tsx').length > 0);
  });
});

describe('linear time', () => {
  it('a 1 MB single line finishes quickly', () => {
    const body = `${IMPORT}const x = [${'a,'.repeat(500000)}];\n`;
    const t = Date.now();
    ids(body);
    assert.ok(Date.now() - t < 5000);
  });
});
