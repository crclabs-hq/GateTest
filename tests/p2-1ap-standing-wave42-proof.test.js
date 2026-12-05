'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const ROOT = path.join(__dirname, '..');
const KubernetesModule = require('../src/modules/kubernetes');
const SystemdModule = require('../src/modules/systemd');
const { auditSystemdContent } = require('../src/core/systemd-cron-auditor');
const { ruleIdentity, classRuleId } = require('../src/core/rule-identity');
const PROMOTED = ['k8s:dangerous-cap', 'k8s:lb-open-world', 'k8s:no-limits', 'systemd:runs-as-root', 'systemd:service-runs-as-root-without-sandbox'];
const norm = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();

async function runMod(Mod, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w42-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, 'utf8');
    }
    const r = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await new Mod().run(r, { projectRoot: dir });
    return r.checks.filter((c) => !c.passed).map((c) => classRuleId(ruleIdentity(c)) || ruleIdentity(c));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('P2.1ap Wave 42 — K8s & systemd rule standing promotion + real-world FP fixes', () => {
  it('promotes all 5 rules to proven standing (n>=73, WLB>=0.95) with synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website/app/data/rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(path.join(ROOT, 'lib/rule-standing.json'), 'utf8'), webRaw);
    const ledger = JSON.parse(webRaw);
    for (const id of PROMOTED) {
      const e = ledger.rules.find((r) => r.ruleId === id);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, `${id} failed bar`);
    }
  });

  it('enforces zero holdout/real-world overlap, <=2 TP per (rule,repo), pinned 40-hex SHAs, and >=10 negative controls', () => {
    const vDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus/verdicts/p2-1ap-real-world-oss-2026-12-05.json'), 'utf8'));
    const pDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/proofs/p2-1ap-real-world-oss-2026-12-05.json'), 'utf8'));
    const blocked = new Set([
      ...(JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus/holdout/list.json'), 'utf8')).repos || []),
      ...(JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus/real-world.json'), 'utf8')).repos || []),
    ].map((r) => norm(r.url || r.repo || r.name || r)));
    assert.deepEqual(vDoc.apply, PROMOTED);
    assert.ok(pDoc.negativeControls.cleanRepos >= 10 && pDoc.negativeControls.falseBlocks === 0);
    const perRepo = new Map();
    for (const r of pDoc.repositories) { assert.ok(!blocked.has(norm(r.slug))); assert.match(r.sha, /^[0-9a-f]{40}$/); }
    for (const v of vDoc.verdicts) {
      assert.ok(!blocked.has(norm(v.repo)));
      const k = `${v.rule}\0${norm(v.repo)}`;
      perRepo.set(k, (perRepo.get(k) || 0) + (v.verdict === 'real' ? 1 : 0));
      assert.ok(perRepo.get(k) <= 2, `cap exceeded: ${k}`);
    }
  });

  // control-pair: k8s:dangerous-cap
  it('control-pair k8s:dangerous-cap: fires on capabilities.add; quiet on capabilities.drop: [ALL]', async () => {
    const cap = (add) => `apiVersion: v1\nkind: Pod\nspec:\n  containers:\n  - name: a\n    image: app:1.0\n    securityContext:\n      capabilities:\n        add:\n          - ${add}\n        drop:\n          - ALL\n`;
    assert.equal((await runMod(KubernetesModule, { 'b.yaml': cap('NET_ADMIN') })).filter((x) => x === 'k8s:dangerous-cap').length, 1);
    assert.equal((await runMod(KubernetesModule, { 'g.yaml': cap('NET_BIND_SERVICE') })).filter((x) => x === 'k8s:dangerous-cap').length, 0);
  });

  // control-pair: k8s:lb-open-world
  it('control-pair k8s:lb-open-world: fires on public LB (incl. non-internal AWS LB annotations); quiet with sourceRanges, internal LB, or CRDs', async () => {
    const svc = (ann) => `apiVersion: v1\nkind: Service\n${ann ? `metadata:\n  annotations:\n    ${ann}\n` : ''}spec:\n  type: LoadBalancer\n  ports: [{port: 80}]\n`;
    const bad = [svc(), svc('service.beta.kubernetes.io/aws-load-balancer-cross-zone-load-balancing-enabled: "true"'), svc('service.beta.kubernetes.io/aws-load-balancer-connection-draining-enabled: "true"'), svc('service.beta.kubernetes.io/aws-load-balancer-internal: "false"')];
    const good = ['apiVersion: v1\nkind: Service\nspec:\n  loadBalancerSourceRanges: [10.0.0.0/8]\n  type: LoadBalancer\n', svc('service.beta.kubernetes.io/aws-load-balancer-internal: "true"'), svc('service.beta.kubernetes.io/aws-load-balancer-scheme: internal'), svc('service.beta.kubernetes.io/azure-load-balancer-internal: "true"'), svc('cloud.google.com/load-balancer-type: Internal'), svc('networking.gke.io/load-balancer-type: Internal'), svc('oci.oraclecloud.com/load-balancer-internal: "true"'), svc('service.beta.kubernetes.io/alibaba-cloud-loadbalancer-address-type: intranet'), svc('service.beta.kubernetes.io/openstack-internal-load-balancer: "true"'), 'apiVersion: example.io/v1\nkind: OSRMCluster\nspec:\n  service:\n    type: LoadBalancer\n'];
    for (const y of bad) assert.ok((await runMod(KubernetesModule, { 'b.yaml': y })).includes('k8s:lb-open-world'), y);
    for (const y of good) assert.ok(!(await runMod(KubernetesModule, { 'g.yaml': y })).includes('k8s:lb-open-world'), y);
  });

  // control-pair: k8s:no-limits
  it('control-pair k8s:no-limits: fires on bare/env-first/args-first containers; quiet on nested ports/env, Helm resources, and inline-secret FPs', async () => {
    const bad = ['apiVersion: v1\nkind: Pod\nspec:\n  containers:\n  - image: app:1.0\n    name: bare\n', 'apiVersion: v1\nkind: Pod\nspec:\n  containers:\n  - env:\n      - name: FOO\n        value: bar\n    image: app:1.0\n    name: envfirst\n', 'apiVersion: v1\nkind: Pod\nspec:\n  containers:\n  - args:\n      - --serve\n    image: app:1.0\n    name: argsfirst\n'];
    const good = 'apiVersion: v1\nkind: Pod\nspec:\n  containers:\n  - env:\n    - name: AUTH_TOKEN\n      value: /var/run/secrets/token\n    - name: API_KEY\n      value: PLACEHOLDER_SECRET_VALUE\n    image: app:1.0\n    name: ok\n    ports:\n    - name: metrics\n      containerPort: 9090\n    resources:\n{{ toYaml .Values.resources | indent 6 }}\n';
    for (const y of bad) assert.ok((await runMod(KubernetesModule, { 'b.yaml': y })).includes('k8s:no-limits'), y);
    const clean = await runMod(KubernetesModule, { 'g.yaml': good });
    assert.ok(!clean.includes('k8s:no-limits') && !clean.includes('k8s:inline-secret'));
  });

  // control-pair: systemd:runs-as-root
  // control-pair: systemd:service-runs-as-root-without-sandbox
  it('control-pair systemd:runs-as-root & systemd:service-runs-as-root-without-sandbox', async () => {
    const bad = '[Service]\nUser=root\nExecStart=/usr/bin/node /opt/app.js --port 8080\n[Install]\nWantedBy=multi-user.target\n';
    const noUser = '[Service]\nExecStart=/usr/bin/node /opt/app.js --port 8080\n';
    const okUser = '[Service]\nExecStart=/usr/bin/node /opt/app.js --port 8080\n[Install]\nWantedBy=graphical-session.target\n';
    const okOne = '[Service]\nType=oneshot\nExecStart=/usr/local/bin/migrate.sh\n';
    const okBox = '[Service]\nUser=app\nNoNewPrivileges=true\nProtectSystem=strict\nExecStart=/usr/bin/node /opt/app.js --port 8080\n';
    assert.ok((await runMod(SystemdModule, { 'deploy/api.service': bad })).includes('systemd:runs-as-root'));
    assert.ok((await runMod(SystemdModule, { 'services/user/api.service': noUser })).includes('systemd:runs-as-root'));
    assert.ok(!(await runMod(SystemdModule, { 'systemd/user/app.service': noUser, 'deploy/ok.service': okBox })).includes('systemd:runs-as-root'));
    assert.equal(auditSystemdContent(bad, 'deploy/api.service').findings.filter((f) => f.ruleId === 'systemd:service-runs-as-root-without-sandbox').length, 1);
    assert.equal(auditSystemdContent(noUser, 'services/user/api.service').findings.filter((f) => f.ruleId === 'systemd:service-runs-as-root-without-sandbox').length, 1);
    for (const [p, c] of [['systemd/user/app.service', noUser], ['deploy/u.service', okUser], ['deploy/m.service', okOne], ['deploy/ok.service', okBox]]) {
      assert.equal(auditSystemdContent(c, p).findings.filter((f) => f.ruleId === 'systemd:service-runs-as-root-without-sandbox').length, 0, p);
    }
  });
});
