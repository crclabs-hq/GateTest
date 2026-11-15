const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const KubernetesModule = require('../src/modules/kubernetes');

async function scan(root) {
  const r = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  await new KubernetesModule().run(r, { projectRoot: root });
  return r;
}

const IMG = 'myrepo/app@sha256:deadbeef1234567890deadbeef1234567890deadbeef1234567890deadbeefde';
function deployment(name, indentless, { hardened }) {
  const c = indentless ? '      ' : '        ';
  const body = hardened
    ? [`${c}  image: ${IMG}`, `${c}  resources:`, `${c}    limits:`, `${c}      cpu: 500m`, `${c}      memory: 256Mi`,
      `${c}  readinessProbe:`, `${c}    httpGet: { path: /ready, port: 8080 }`]
    : [`${c}  image: ${IMG}`];
  return [
    'apiVersion: apps/v1', 'kind: Deployment', 'metadata:', `  name: ${name}`, 'spec:', '  template:', '    spec:',
    '      containers:', `${indentless ? '      ' : '        '}- name: ${name}`, ...body,
  ].join('\n');
}

const names = (r, p) => r.checks.filter((c) => c.name.startsWith(p)).map((c) => c.container);

describe('kubernetes container discovery: indentless and indented sequences', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ri-k8s-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const put = (content) => fs.writeFileSync(path.join(tmp, 'd.yaml'), content + '\n');

  for (const indentless of [false, true]) {
    const form = indentless ? 'indentless' : 'indented';
    it(`${form}: a bare container fires no-limits and no-probes`, async () => {
      put(deployment('bare', indentless, { hardened: false }));
      const r = await scan(tmp);
      assert.deepStrictEqual(names(r, 'k8s:no-limits:'), ['bare']);
      assert.deepStrictEqual(names(r, 'k8s:no-probes:'), ['bare']);
    });
    it(`${form}: a container with limits and a probe stays quiet`, async () => {
      put(deployment('good', indentless, { hardened: true }));
      const r = await scan(tmp);
      assert.deepStrictEqual(names(r, 'k8s:no-limits:'), []);
      assert.deepStrictEqual(names(r, 'k8s:no-probes:'), []);
    });
  }

  it('multi-document: each document is judged on its own containers', async () => {
    put([deployment('bare-a', true, { hardened: false }), '---', deployment('good-b', true, { hardened: true }),
      '---', deployment('bare-c', false, { hardened: false })].join('\n'));
    const r = await scan(tmp);
    assert.deepStrictEqual(names(r, 'k8s:no-limits:').sort(), ['bare-a', 'bare-c']);
  });

  it('indentless: two containers, only the second lacks limits', async () => {
    put([
      'apiVersion: v1', 'kind: Pod', 'metadata:', '  name: p', 'spec:', '  containers:',
      '  - name: one', `    image: ${IMG}`, '    resources:', '      limits: { cpu: 1, memory: 1Gi }',
      '    livenessProbe:', '      exec: { command: [true] }',
      '  - name: two', `    image: ${IMG}`,
      '  volumes: []',
    ].join('\n'));
    const r = await scan(tmp);
    assert.deepStrictEqual(names(r, 'k8s:no-limits:'), ['two']);
    assert.deepStrictEqual(names(r, 'k8s:no-probes:'), ['two']);
  });

  it('initContainers are not judged as containers', async () => {
    put([
      'apiVersion: v1', 'kind: Pod', 'metadata:', '  name: p', 'spec:', '  initContainers:',
      '  - name: init', `    image: ${IMG}`,
    ].join('\n'));
    const r = await scan(tmp);
    assert.deepStrictEqual(names(r, 'k8s:no-limits:'), []);
  });
});

describe('kubernetes container discovery: block scalars are data', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ri-k8s-b-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const put = (content) => fs.writeFileSync(path.join(tmp, 'd.yaml'), content + '\n');
  const cm = (scalar, body) => [
    'apiVersion: v1', 'kind: ConfigMap', 'metadata:', '  name: tpl', 'data:', `  pod.yaml: ${scalar}`,
    ...body.map((l) => '    ' + l),
  ];

  for (const scalar of ['|', '>-', '|2']) {
    it(`indentless containers inside a "${scalar}" literal are not findings`, async () => {
      put(cm(scalar, ['spec:', '  containers:', '  - name: embedded', `    image: ${IMG}`]).join('\n'));
      const r = await scan(tmp);
      assert.deepStrictEqual(names(r, 'k8s:no-limits:'), []);
      assert.deepStrictEqual(names(r, 'k8s:no-probes:'), []);
    });
    it(`indented containers inside a "${scalar}" literal are not findings`, async () => {
      put(cm(scalar, ['spec:', '  containers:', '    - name: embedded', `      image: ${IMG}`]).join('\n'));
      const r = await scan(tmp);
      assert.deepStrictEqual(names(r, 'k8s:no-limits:'), []);
    });
  }

  it('control: a real bare container after the literal is still found, in both styles', async () => {
    put([...cm('|', ['containers:', '- name: embedded']), '---', deployment('real-a', true, { hardened: false }),
      '---', deployment('real-b', false, { hardened: false })].join('\n'));
    const r = await scan(tmp);
    assert.deepStrictEqual(names(r, 'k8s:no-limits:').sort(), ['real-a', 'real-b']);
  });

  it('control: a sibling key after the literal ends the scalar (container beside it still found)', async () => {
    put([
      'apiVersion: v1', 'kind: Pod', 'metadata:', '  name: p', 'spec:', '  containers:',
      '  - name: c', '    command: ["sh"]', '    args:', '    - |', '      echo hi', `    image: ${IMG}`,
    ].join('\n'));
    assert.deepStrictEqual(names(await scan(tmp), 'k8s:no-limits:'), ['c']);
  });
});
