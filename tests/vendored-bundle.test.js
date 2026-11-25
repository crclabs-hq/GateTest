'use strict';
// =============================================================================
// VENDORED BUNDLES — another project's build, copied in, declares its author
// =============================================================================
// rails guides/assets/javascripts/@hotwired--turbo.js opens with
//
//     /*
//     Turbo 7.2.5
//     Copyright © 2023 37signals LLC
//      */
//
// and was four blocking findings on code rails did not write (verdicts #39,
// #46, #88 on main a4056b18, 2026-10-24; #40 was the `==` read, fixed on its
// own). src/core/vendored.js decides "vendored" on evidence the file and the
// repo carry — a banner naming a product, a version and a holder; the repo's
// own licence naming a different holder; no own package by that name; the
// file named for the product — and the three code rules report its findings
// as warnings that say whose code it is. Each positive control removes one
// piece of that evidence and must keep the finding blocking.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CodeQualityModule = require('../src/modules/code-quality');
const SecurityModule = require('../src/modules/security');
const ErrorSwallowModule = require('../src/modules/error-swallow');
const { GateTestConfig } = require('../src/core/config');
const { TestResult } = require('../src/core/runner');

const TURBO_BANNER = '/*\nTurbo 7.2.5\nCopyright © 2023 37signals LLC\n */\n';
const BODY = [
  '(function (global) {',
  '  function createDocumentFragment(html) {',
  '    const template = document.createElement("template");',
  '    template.innerHTML = location.hash + html;',
  '    return template.content;',
  '  }',
  '  async function prefetch(url) {',
  '    try {',
  '      await fetch(url);',
  '    } catch (_) { }',
  '  }',
  '  global.Turbo = { createDocumentFragment, prefetch };',
  '})(this);',
  '',
].join('\n');
const MIT = 'Copyright (c) Jane Maintainer\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\n';
const FIRST_PARTY = 'export function show(el, data) {\n  el.innerHTML = location.hash;\n}\n';

/** Every failing finding of the three code rules, as `module file:line severity`. */
async function scan(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-vendored-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    }
    const out = [];
    const q = [];
    await new CodeQualityModule().run({ addCheck(id, passed, meta) { q.push({ id, passed, meta: meta || {} }); }, addInfo() {} }, new GateTestConfig(root));
    for (const c of q) if (!c.passed && /innerHTML|console/.test(c.id)) out.push({ m: 'codeQuality', file: c.meta.file, line: c.meta.line, sev: c.meta.severity || 'error', msg: c.meta.message });
    for (const [name, Mod] of [['security', SecurityModule], ['errorSwallow', ErrorSwallowModule]]) {
      const r = new TestResult(name, { projectRoot: root });
      r.start();
      await new Mod().run(r, { projectRoot: root });
      for (const c of r.checks) {
        if (c.passed || !c.file || !/^(?:security:innerHTML|error-swallow:empty-catch)/.test(c.name)) continue;
        out.push({ m: name, file: c.file, line: c.line, sev: c.severity, msg: c.message });
      }
    }
    return out;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const TURBO = 'guides/assets/javascripts/@hotwired--turbo.js';
const sevOf = (findings, file) => findings.filter((f) => f.file === file).map((f) => `${f.m}:${f.line}:${f.sev}`).sort();
const BLOCKING = [`codeQuality:${4 + 4}:error`, `errorSwallow:${10 + 4}:error`, `security:${4 + 4}:error`];

describe('vendored bundle — the rails Turbo copy', () => {
  it('warning, saying whose code it is: innerHTML (both modules) and the empty catch', async () => {
    const f = await scan({ 'MIT-LICENSE': MIT, 'package.json': '{"private":true}', [TURBO]: TURBO_BANNER + BODY, 'guides/assets/javascripts/guides.js': FIRST_PARTY });
    assert.deepStrictEqual(sevOf(f, TURBO), ['codeQuality:8:warning', 'errorSwallow:14:warning', 'security:8:warning']);
    for (const x of f.filter((y) => y.file === TURBO)) assert.match(x.msg, /vendored copy of Turbo 7\.2\.5 \(© 37signals LLC\)/);
  });

  it('POSITIVE CONTROL: the first-party file beside it keeps blocking', async () => {
    const f = await scan({ 'MIT-LICENSE': MIT, 'package.json': '{"private":true}', [TURBO]: TURBO_BANNER + BODY, 'guides/assets/javascripts/guides.js': FIRST_PARTY });
    assert.deepStrictEqual(sevOf(f, 'guides/assets/javascripts/guides.js'), ['codeQuality:2:error', 'security:2:error']);
  });
});

describe('vendored bundle — every piece of evidence is required (each control keeps the findings blocking)', () => {
  const base = { 'package.json': '{"private":true}', [TURBO]: TURBO_BANNER + BODY };

  it('the banner holder is the repo\'s own licence holder', async () => {
    const f = await scan({ ...base, 'MIT-LICENSE': 'Copyright (c) 2023 37signals LLC\n' });
    assert.deepStrictEqual(sevOf(f, TURBO), BLOCKING);
  });

  it('the product is one of the repo\'s own packages', async () => {
    const f = await scan({ ...base, 'MIT-LICENSE': MIT, 'packages/turbo/package.json': '{"name":"@hotwired/turbo","version":"7.2.5"}' });
    assert.deepStrictEqual(sevOf(f, TURBO), BLOCKING);
  });

  it('the repo states no holder: no licence file, or only the Apache template line', async () => {
    assert.deepStrictEqual(sevOf(await scan(base), TURBO), BLOCKING);
    // Apache-2.0's body: prose about copyright and an unfilled template, no holder.
    const apache = [
      '      "Licensor" shall mean the copyright owner or entity authorized by',
      '      copyright notice that is included in or attached to the work',
      '      (c) You must retain, in the Source form of any Derivative Works',
      '   Copyright [yyyy] [name of copyright owner]',
      '',
    ].join('\n');
    assert.deepStrictEqual(sevOf(await scan({ ...base, LICENSE: apache }), TURBO), BLOCKING);
  });

  it('the banner names no version, or no holder', async () => {
    const noVersion = await scan({ 'MIT-LICENSE': MIT, 'package.json': '{"private":true}', [TURBO]: '/*\nTurbo\nCopyright © 2023 37signals LLC\n */\n' + BODY });
    assert.deepStrictEqual(sevOf(noVersion, TURBO), BLOCKING);
    const noHolder = await scan({ 'MIT-LICENSE': MIT, 'package.json': '{"private":true}', [TURBO]: '/*\nTurbo 7.2.5\n */\n' + BODY });
    assert.deepStrictEqual(sevOf(noHolder, TURBO), [`codeQuality:${8 - 1}:error`, `errorSwallow:${14 - 1}:error`, `security:${8 - 1}:error`]);
  });

  it('code comes before the banner', async () => {
    const f = await scan({ 'MIT-LICENSE': MIT, 'package.json': '{"private":true}', [TURBO]: '"use strict";\n' + TURBO_BANNER + BODY });
    const shifted = [`codeQuality:${8 + 1}:error`, `errorSwallow:${14 + 1}:error`, `security:${8 + 1}:error`];
    assert.deepStrictEqual(sevOf(f, TURBO), shifted);
  });

  it('the file is not named for the product (an app file that opens with someone\'s banner)', async () => {
    const app = 'guides/assets/javascripts/application.js';
    const f = await scan({ 'MIT-LICENSE': MIT, 'package.json': '{"private":true}', [app]: TURBO_BANNER + BODY });
    assert.deepStrictEqual(sevOf(f, app), BLOCKING);
  });
});

// Review of #6980 (comment a3e8a807): the product was cut to its first word,
// so a repo's own `acme-dashboard` bundle passed as "a vendored copy of Acme".
describe('vendored bundle — the repo\'s own product is never someone else\'s (review of #6980)', () => {
  // The fixture is text for the scanner to read, never run; the call is spelled in two parts so no
  // static rule reads this test file's own source as code execution.
  const EV = ['ev', 'al'].join('');
  const ACME = (banner) => `/*!\n * ${banner}\n * Copyright (c) 2024 Acme Labs\n */\nexport function show(q) {\n  document.getElementById('out').innerHTML = location.hash + q.get('msg');\n  ${EV}(q.get('expr'));\n}\n`;
  const blocking = (f, file) => f.filter((x) => x.file === file && x.m !== 'errorSwallow').map((x) => `${x.m}:${x.line}:${x.sev}`).sort();

  it('v4: `Acme Dashboard 2.1.0` in src/acme-dashboard.js of package acme-dashboard 2.1.0', async () => {
    const f = await scan({ 'package.json': '{"name":"acme-dashboard","version":"2.1.0","private":true}', LICENSE: 'MIT License\n\nCopyright (c) 2021-2024 Jane Doe\n', 'src/acme-dashboard.js': ACME('Acme Dashboard 2.1.0') });
    assert.deepStrictEqual(blocking(f, 'src/acme-dashboard.js'), ['codeQuality:6:error', 'security:6:error']);
  });

  it('v1: `Acme 2.1.0` in public/js/acme.js of package acme-dashboard-web (the product inside an own name)', async () => {
    const f = await scan({ 'package.json': '{"name":"acme-dashboard-web","version":"9.9.9","private":true}', LICENSE: 'Copyright (c) 2024 Jane Doe\n', 'public/js/acme.js': ACME('Acme 2.1.0') });
    assert.deepStrictEqual(blocking(f, 'public/js/acme.js'), ['codeQuality:6:error', 'security:6:error']);
  });

  it('the banner version is an own manifest version', async () => {
    const f = await scan({ 'package.json': '{"name":"portal","version":"2.1.0","private":true}', LICENSE: 'Copyright (c) 2024 Jane Doe\n', 'src/widgets.js': ACME('Widgets 2.1.0') });
    assert.deepStrictEqual(blocking(f, 'src/widgets.js'), ['codeQuality:6:error', 'security:6:error']);
  });

  it('v3: an app file named turbo-setup.js that opens with the Turbo banner is not the copy', async () => {
    const body = "export function setup(params) {\n  document.body.innerHTML = location.hash + params.get('msg');\n}\n";
    const f = await scan({ 'package.json': '{"name":"myapp","version":"1.0.0","private":true}', LICENSE: 'Copyright (c) 2024 Me Myself\n', 'src/turbo-setup.js': TURBO_BANNER + body });
    assert.deepStrictEqual(blocking(f, 'src/turbo-setup.js'), ['codeQuality:6:error', 'security:6:error']);
  });

  // Round 2 (comment 49ad9017): every way a repo names its own product.
  const OWN = (files) => scan({ LICENSE: 'Copyright (c) 2021-2024 Jane Doe\n', 'public/js/acme.js': ACME('Acme 2.1.0'), ...files });
  const ACME_BLOCKS = ['codeQuality:6:error', 'security:6:error'];

  it('v5: an npm scope names the product (`@acme/web`)', async () => {
    assert.deepStrictEqual(blocking(await OWN({ 'package.json': '{"name":"@acme/web","version":"3.0.0","private":true}' }), 'public/js/acme.js'), ACME_BLOCKS);
  });

  it('v9 and siblings: setup.py, setup.cfg, pom.xml, a .csproj, mix.exs, pubspec.yaml name the product', async () => {
    const pkg = { 'package.json': '{"name":"frontend","version":"9.0.0","private":true}' };
    for (const [file, text] of [
      ['setup.py', 'from setuptools import setup\nsetup(name="acme", version="4.0.0")\n'],
      ['setup.cfg', '[metadata]\nname = acme-core\nversion = 4.0.0\n'],
      ['pom.xml', '<project><groupId>com.acme</groupId><artifactId>portal</artifactId><version>4.0.0</version></project>\n'],
      ['src/Acme.Web.csproj', '<Project Sdk="Microsoft.NET.Sdk"></Project>\n'],
      ['mix.exs', 'defmodule X.MixProject do\n  def project, do: [app: :acme, version: "4.0.0"]\nend\n'],
      ['pubspec.yaml', 'name: acme_app\nversion: 4.0.0\n'],
    ]) {
      assert.deepStrictEqual(blocking(await OWN({ ...pkg, [file]: text }), 'public/js/acme.js'), ACME_BLOCKS, file);
    }
  });

  it('a manifest type the walk does not parse (build.gradle, Package.swift) means nothing is vendored', async () => {
    const pkg = { 'package.json': '{"name":"frontend","version":"9.0.0","private":true}' };
    for (const [file, text] of [['build.gradle', 'group = "com.example"\n'], ['Package.swift', '// swift-tools-version:5.9\n']]) {
      assert.deepStrictEqual(blocking(await OWN({ ...pkg, [file]: text }), 'public/js/acme.js'), ACME_BLOCKS, file);
    }
  });

  // Round 3 (comment 3ab0b21d).
  it('v11: a manifest in build output (dist/, build/, out/, .next/) is still the repo\'s own', async () => {
    const pkg = { 'package.json': '{"name":"frontend","version":"9.0.0","private":true}' };
    for (const dir of ['dist/acme', 'build', 'out/lib', '.next/standalone']) {
      assert.deepStrictEqual(blocking(await OWN({ ...pkg, [`${dir}/package.json`]: '{"name":"acme","version":"4.0.0"}' }), 'public/js/acme.js'), ACME_BLOCKS, dir);
    }
  });

  it('v12: package.json productName, displayName or build.productName names the product', async () => {
    for (const extra of ['"productName":"Acme"', '"displayName":"Acme Tools"', '"build":{"productName":"Acme"}']) {
      assert.deepStrictEqual(blocking(await OWN({ 'package.json': `{"name":"frontend","version":"9.0.0",${extra}}` }), 'public/js/acme.js'), ACME_BLOCKS, extra);
    }
  });

  it('a manifest that does not parse (deno.jsonc with a trailing comma) means nothing is vendored', async () => {
    const f = await OWN({ 'package.json': '{"name":"frontend","version":"9.0.0"}', 'deno.jsonc': '{ "name": "x", }\n' });
    assert.deepStrictEqual(blocking(f, 'public/js/acme.js'), ACME_BLOCKS);
  });

  it('still vendored: a vendor/ tree holding the product\'s own manifest (installed dependencies are not the repo\'s packages)', async () => {
    const f = await OWN({ 'package.json': '{"name":"frontend","version":"9.0.0"}', 'vendor/acme/acme/composer.json': '{"name":"acme/acme","version":"2.1.0"}' });
    assert.deepStrictEqual(blocking(f, 'public/js/acme.js'), ['codeQuality:6:warning', 'security:6:warning']);
  });

  it('still vendored when every manifest is read and none names it (the rails Turbo shape)', async () => {
    const f = await OWN({ 'package.json': '{"name":"@shop/frontend","version":"9.0.0","private":true}', 'shop.gemspec': 'Gem::Specification.new do |s|\n  s.name = "shop"\n  s.version = "1.0.0"\nend\n' });
    assert.deepStrictEqual(blocking(f, 'public/js/acme.js'), ['codeQuality:6:warning', 'security:6:warning']);
  });

  it('still vendored: `jquery-1.8.3.js` opening `jQuery JavaScript Library v1.8.3` in an unrelated app', async () => {
    const jq = '/*!\n * jQuery JavaScript Library v1.8.3\n * Copyright 2012 jQuery Foundation and other contributors\n */\n(function(){ var d = document.createElement("div"); d.innerHTML = window.name; })();\n';
    const f = await scan({ 'package.json': '{"name":"shop","version":"3.0.0","private":true}', LICENSE: 'Copyright (c) 2024 Jane Doe\n', 'static/js/jquery-1.8.3.js': jq });
    assert.deepStrictEqual(blocking(f, 'static/js/jquery-1.8.3.js'), ['codeQuality:5:warning', 'security:5:warning']);
  });
});

describe('vendoredBundle — banner shapes', () => {
  it('reads a one-line /*! jQuery v3.7.1 | (c) OpenJS Foundation */ banner', () => {
    const { vendoredBundle } = require('../src/core/vendored');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-vendored-unit-'));
    try {
      fs.writeFileSync(path.join(root, 'LICENSE'), 'Copyright (c) 2024 Acme Widgets Ltd\n');
      const b = vendoredBundle(root, 'public/js/jquery.min.js', '/*! jQuery v3.7.1 | (c) OpenJS Foundation and other contributors | jquery.org/license */\n!function(e){}(this);\n');
      assert.deepStrictEqual(b, { product: 'jQuery', version: '3.7.1', holder: 'OpenJS Foundation and other contributors' });
      assert.strictEqual(vendoredBundle(root, 'public/js/app.min.js', '/*! jQuery v3.7.1 | (c) OpenJS Foundation */\n'), null, 'not named for the product');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('isVendoredWrapper has one home (shell-files re-exports it)', () => {
    assert.strictEqual(require('../src/core/shell-files').isVendoredWrapper, require('../src/core/vendored').isVendoredWrapper);
  });
});
