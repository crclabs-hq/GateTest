const { describe, test, expect, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const KubernetesModule = require('../modules/kubernetes');

const tempDirs = [];

function makeTempProject(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-k8s-test-'));
  tempDirs.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
  }
  return root;
}

function createResult() {
  const checks = [];
  return {
    checks,
    addCheck(name, passed, details) {
      checks.push({ name, passed, details });
    },
    failed() {
      return checks.filter((c) => !c.passed);
    },
    failedWithPrefix(prefix) {
      return checks.filter((c) => !c.passed && c.name.startsWith(prefix));
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('KubernetesModule', () => {
  test('skips scan when no Kubernetes manifests exist', async () => {
    const projectRoot = makeTempProject({
      'config.yaml': 'name: not-a-manifest\napiVersion: v1\n',
      'other.yml': 'kind: Deployment\nmetadata:\n  name: missing-api-version\n',
    });

    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    expect(result.checks).toHaveLength(1);
    expect(result.checks[0].name).toBe('k8s:no-files');
    expect(result.checks[0].passed).toBe(true);
    expect(result.checks[0].details.severity).toBe('info');
  });

  test('excludes .github/workflows and .terraform directories', async () => {
    const vulnerable = [
      'apiVersion: v1',
      'kind: Pod',
      'spec:',
      '  hostNetwork: true',
      '  containers:',
      '    - name: app',
      '      image: nginx:latest',
      '      securityContext:',
      '        privileged: true',
    ].join('\n');

    const clean = [
      'apiVersion: v1',
      'kind: ConfigMap',
      'metadata:',
      '  name: settings',
      'data:',
      '  LOG_LEVEL: info',
    ].join('\n');

    const projectRoot = makeTempProject({
      '.github/workflows/deploy.yml': vulnerable,
      '.terraform/generated.yaml': vulnerable,
      'k8s/configmap.yaml': clean,
    });

    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    expect(result.failed()).toHaveLength(0);
    const scanning = result.checks.find((c) => c.name === 'k8s:scanning');
    const summary = result.checks.find((c) => c.name === 'k8s:summary');
    expect(scanning.details.message).toBe('Scanning 1 Kubernetes manifest(s)');
    expect(summary.details.message).toBe('Kubernetes scan: 1 file(s), 0 issue(s)');
  });

  test('passes a hardened Deployment manifest with zero issues', async () => {
    const manifest = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: web',
      'spec:',
      '  template:',
      '    spec:',
      '      hostNetwork: false',
      '      hostPID: false',
      '      hostIPC: false',
      '      containers:',
      '        - name: web',
      '          image: ghcr.io/acme/web:v1.4.2',
      '          securityContext:',
      '            privileged: false',
      '            allowPrivilegeEscalation: false',
      '            runAsUser: 1000',
      '            capabilities:',
      '              drop:',
      '                - ALL',
      '              add:',
      '                - NET_BIND_SERVICE',
      '          env:',
      '            - name: API_TOKEN',
      '              valueFrom:',
      '                secretKeyRef:',
      '                  name: web-secrets',
      '                  key: token',
      '          resources:',
      '            limits:',
      '              cpu: "500m"',
      '              memory: "256Mi"',
      '          readinessProbe:',
      '            httpGet:',
      '              path: /ready',
      '              port: 8080',
      '          livenessProbe:',
      '            httpGet:',
      '              path: /health',
      '              port: 8080',
      '      volumes:',
      '        - name: logs',
      '          hostPath:',
      '            path: /var/log/acme',
    ].join('\n');

    const projectRoot = makeTempProject({ 'deploy.yaml': manifest });
    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    expect(result.failed()).toHaveLength(0);
  });

  test('flags privileged, host namespaces, privilege escalation, and runAsUser 0', async () => {
    const manifest = [
      'apiVersion: v1',
      'kind: Pod',
      'spec:',
      '  hostNetwork: true',
      '  hostPID: true',
      '  hostIPC: true',
      '  containers:',
      '    - name: debug',
      '      image: alpine:3.20',
      '      securityContext:',
      '        privileged: true',
      '        allowPrivilegeEscalation: true',
      '        runAsUser: 0',
      '      resources:',
      '        limits:',
      '          cpu: "100m"',
      '      livenessProbe:',
      '        exec:',
      '          command: ["true"]',
    ].join('\n');

    const projectRoot = makeTempProject({ 'pod.yaml': manifest });
    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    const failedNames = result.failed().map((c) => c.name);
    expect(failedNames).toEqual([
      'k8s:hostnetwork:pod.yaml:4',
      'k8s:hostpid:pod.yaml:5',
      'k8s:hostipc:pod.yaml:6',
      'k8s:privileged:pod.yaml:11',
      'k8s:privilege-escalation:pod.yaml:12',
      'k8s:run-as-root:pod.yaml:13',
    ]);
    for (const check of result.failed()) {
      expect(check.details.severity).toBe('error');
      expect(check.details.kind).toBe('Pod');
    }
  });

  test('flags untagged and :latest images while allowing pinned, digest, template, anchor, and URL refs', async () => {
    const manifest = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  annotations:',
      '    image: https://example.com/icon.png',
      'spec:',
      '  template:',
      '    spec:',
      '      containers:',
      '        - name: bad-latest',
      '          image: nginx:latest',
      '          resources:',
      '            limits:',
      '              cpu: "100m"',
      '          readinessProbe:',
      '            tcpSocket:',
      '              port: 80',
      '        - name: bad-untagged',
      '          image: registry.internal:5000/team/app',
      '          resources:',
      '            limits:',
      '              cpu: "100m"',
      '          readinessProbe:',
      '            tcpSocket:',
      '              port: 80',
      '        - name: good-pinned',
      '          image: registry.internal:5000/team/app:v2.3.1',
      '          resources:',
      '            limits:',
      '              cpu: "100m"',
      '          readinessProbe:',
      '            tcpSocket:',
      '              port: 80',
      '        - name: good-digest',
      '          image: nginx@sha256:0123456789abcdef0123456789abcdef',
      '          resources:',
      '            limits:',
      '              cpu: "100m"',
      '          readinessProbe:',
      '            tcpSocket:',
      '              port: 80',
      '        - name: good-template',
      '          image: "{{ .Values.image.repo }}:{{ .Values.image.tag }}"',
      '          resources:',
      '            limits:',
      '              cpu: "100m"',
      '          readinessProbe:',
      '            tcpSocket:',
      '              port: 80',
      '        - name: good-envsubst',
      '          image: $CONTAINER_IMAGE',
      '          resources:',
      '            limits:',
      '              cpu: "100m"',
      '          readinessProbe:',
      '            tcpSocket:',
      '              port: 80',
      '        - name: good-alias',
      '          image: *shared-image',
      '          resources:',
      '            limits:',
      '              cpu: "100m"',
      '          readinessProbe:',
      '            tcpSocket:',
      '              port: 80',
      '        - name: good-null',
      '          image: null',
      '          resources:',
      '            limits:',
      '              cpu: "100m"',
      '          readinessProbe:',
      '            tcpSocket:',
      '              port: 80',
    ].join('\n');

    const projectRoot = makeTempProject({ 'images.yaml': manifest });
    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    const imageFlags = result.failedWithPrefix('k8s:image-tag:');
    expect(imageFlags).toHaveLength(2);
    expect(imageFlags[0].details.line).toBe(11);
    expect(imageFlags[0].details.message).toContain('uses :latest');
    expect(imageFlags[1].details.line).toBe(19);
    expect(imageFlags[1].details.message).toContain('is untagged');
  });

  test('flags dangerous hostPath mounts while ignoring safe paths and Ingress root path', async () => {
    const manifest = [
      'apiVersion: v1',
      'kind: Pod',
      'spec:',
      '  volumes:',
      '    - name: dockersock',
      '      hostPath:',
      '        path: /var/run/docker.sock',
      '    - name: rootfs',
      '      hostPath:',
      '        path: "/"',
      '    - name: safe-logs',
      '      hostPath:',
      '        path: /var/log/pods',
    ].join('\n');

    const ingress = [
      'apiVersion: networking.k8s.io/v1',
      'kind: Ingress',
      'spec:',
      '  rules:',
      '    - http:',
      '        paths:',
      '          - path: /',
      '            pathType: Prefix',
    ].join('\n');

    const projectRoot = makeTempProject({
      'mounts.yaml': manifest,
      'ingress.yaml': ingress,
    });
    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    const mountFlags = result.failedWithPrefix('k8s:dangerous-host-mount:');
    expect(mountFlags).toHaveLength(2);
    expect(mountFlags.map((c) => c.name)).toEqual([
      'k8s:dangerous-host-mount:mounts.yaml:7',
      'k8s:dangerous-host-mount:mounts.yaml:10',
    ]);
    expect(mountFlags.every((c) => c.details.severity === 'error')).toBe(true);
  });

  test('flags dangerous capabilities under add without flagging drop: [ALL]', async () => {
    const manifest = [
      'apiVersion: v1',
      'kind: Pod',
      'spec:',
      '  containers:',
      '    - name: nettool',
      '      image: busybox:1.36',
      '      securityContext:',
      '        capabilities:',
      '          drop:',
      '            - ALL',
      '          add:',
      '            - SYS_ADMIN',
      '            - NET_RAW',
      '            - SYS_PTRACE',
      '            - NET_BIND_SERVICE',
      '      resources:',
      '        limits:',
      '          cpu: "100m"',
      '      readinessProbe:',
      '        exec:',
      '          command: ["true"]',
    ].join('\n');

    const projectRoot = makeTempProject({ 'caps.yaml': manifest });
    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    const capFlags = result.failedWithPrefix('k8s:dangerous-cap:');
    expect(capFlags.map((c) => c.name)).toEqual([
      'k8s:dangerous-cap:SYS_ADMIN:caps.yaml:12',
      'k8s:dangerous-cap:NET_RAW:caps.yaml:13',
      'k8s:dangerous-cap:SYS_PTRACE:caps.yaml:14',
    ]);
    expect(capFlags.every((c) => c.details.severity === 'warning')).toBe(true);
  });

  test('flags LoadBalancer services without loadBalancerSourceRanges and allows restricted ones', async () => {
    const openLb = [
      'apiVersion: v1',
      'kind: Service',
      'metadata:',
      '  name: public-api',
      'spec:',
      '  type: LoadBalancer',
      '  ports:',
      '    - port: 443',
    ].join('\n');

    const restrictedLb = [
      'apiVersion: v1',
      'kind: Service',
      'metadata:',
      '  name: internal-api',
      'spec:',
      '  type: LoadBalancer',
      '  loadBalancerSourceRanges:',
      '    - 10.0.0.0/8',
      '  ports:',
      '    - port: 443',
    ].join('\n');

    const clusterIp = [
      'apiVersion: v1',
      'kind: Service',
      'metadata:',
      '  name: backend',
      'spec:',
      '  type: ClusterIP',
    ].join('\n');

    const projectRoot = makeTempProject({
      'open-lb.yaml': openLb,
      'restricted-lb.yaml': restrictedLb,
      'cluster-ip.yaml': clusterIp,
    });
    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    const lbFlags = result.failedWithPrefix('k8s:lb-open-world:');
    expect(lbFlags).toHaveLength(1);
    expect(lbFlags[0].name).toBe('k8s:lb-open-world:open-lb.yaml:6');
    expect(lbFlags[0].details.severity).toBe('warning');
  });

  test('flags inline secrets in env values while ignoring short values, non-secret names, and secretKeyRef', async () => {
    const manifest = [
      'apiVersion: v1',
      'kind: Pod',
      'spec:',
      '  containers:',
      '    - name: app',
      '      image: myapp:1.0.0',
      '      env:',
      '        - name: STRIPE_API_KEY',
      '          value: sk_live_0123456789abcdef',
      '        - name: DB_PASSWORD',
      '          value: supersecretpassword123',
      '        - name: SHORT_TOKEN',
      '          value: dev-only',
      '        - name: APP_BANNER',
      '          value: WelcomeToProductionService2026',
      '        - name: AUTH_SECRET',
      '          valueFrom:',
      '            secretKeyRef:',
      '              name: auth',
      '              key: secret',
      '      resources:',
      '        limits:',
      '          cpu: "100m"',
      '      livenessProbe:',
      '        exec:',
      '          command: ["true"]',
    ].join('\n');

    const projectRoot = makeTempProject({ 'env.yaml': manifest });
    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    const secretFlags = result.failedWithPrefix('k8s:inline-secret:');
    expect(secretFlags.map((c) => c.name)).toEqual([
      'k8s:inline-secret:env.yaml:9',
      'k8s:inline-secret:env.yaml:11',
    ]);
    expect(secretFlags[0].details.message).toContain('STRIPE_API_KEY');
    expect(secretFlags[1].details.message).toContain('DB_PASSWORD');
  });

  test('handles both indented and indentless containers sequences and stops at sibling keys', async () => {
    const manifest = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'spec:',
      '  template:',
      '    spec:',
      '      containers:',
      '      - name: healthy-api',
      '        image: myapp:1.2.0',
      '        resources:',
      '          limits:',
      '            cpu: "250m"',
      '        readinessProbe:',
      '          httpGet:',
      '            path: /ready',
      '            port: 8080',
      '      - name: bare-worker',
      '        image: myworker:1.2.0',
      '      volumes:',
      '      - name: scratch-vol',
      '        emptyDir: {}',
    ].join('\n');

    const projectRoot = makeTempProject({ 'indentless.yaml': manifest });
    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    const limitsFlags = result.failedWithPrefix('k8s:no-limits:');
    const probeFlags = result.failedWithPrefix('k8s:no-probes:');

    expect(limitsFlags).toHaveLength(1);
    expect(limitsFlags[0].name).toBe('k8s:no-limits:indentless.yaml:16');
    expect(limitsFlags[0].details.container).toBe('bare-worker');

    expect(probeFlags).toHaveLength(1);
    expect(probeFlags[0].name).toBe('k8s:no-probes:indentless.yaml:16');
    expect(probeFlags[0].details.container).toBe('bare-worker');
  });

  test('ignores rules and fake containers inside YAML block scalars while scanning lines after them', async () => {
    const manifest = [
      'apiVersion: v1',
      'kind: ConfigMap',
      'metadata:',
      '  name: scripts',
      'data:',
      '  example-pod.yaml: |2- # embedded documentation example',
      '    apiVersion: v1',
      '    kind: Pod',
      '    spec:',
      '      hostNetwork: true',
      '',
      '      containers:',
      '        - name: embedded-doc-container',
      '          image: nginx:latest',
      '          securityContext:',
      '            privileged: true',
      '            runAsUser: 0',
      '  items:',
      '    - script: >-',
      '        privileged: true',
      '        allowPrivilegeEscalation: true',
      '      image: nginx:latest',
      '    - |',
      '      hostPID: true',
      '      hostIPC: true',
      '    - hostNetwork: true',
    ].join('\n');

    const projectRoot = makeTempProject({ 'configmap.yaml': manifest });
    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    // Only line 22 (sibling key after `- script: >-`) and line 26 (next sequence item after `- |`) are real YAML structure.
    expect(result.failed().map((c) => c.name)).toEqual([
      'k8s:image-tag:configmap.yaml:22',
      'k8s:hostnetwork:configmap.yaml:26',
    ]);
  });

  test('does not treat limits or probes inside a container block scalar as real container config', async () => {
    const manifest = [
      'apiVersion: v1',
      'kind: Pod',
      'spec:',
      '  containers:',
      '    - name: runner',
      '      image: alpine:3.20',
      '      args:',
      '        - |',
      '          cat <<EOF',
      '          resources:',
      '            limits:',
      '              cpu: "100m"',
      '          readinessProbe:',
      '            tcpSocket:',
      '              port: 80',
      '          EOF',
    ].join('\n');

    const projectRoot = makeTempProject({ 'scalar-container.yaml': manifest });
    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    expect(result.failed().map((c) => c.name)).toEqual([
      'k8s:no-limits:scalar-container.yaml:5',
      'k8s:no-probes:scalar-container.yaml:5',
    ]);
  });

  test('ignores commented lines and reports accurate issue totals in k8s:summary', async () => {
    const manifest = [
      'apiVersion: v1',
      'kind: Pod',
      'spec:',
      '  # hostNetwork: true',
      '  # privileged: true',
      '  containers:',
      '    - name: app',
      '      # image: nginx:latest',
      '      image: nginx:1.27.0',
      '      # runAsUser: 0',
      '      securityContext:',
      '        runAsUser: 0',
      '      resources:',
      '        limits:',
      '          cpu: "100m"',
      '      readinessProbe:',
      '        tcpSocket:',
      '          port: 80',
    ].join('\n');

    const projectRoot = makeTempProject({ 'comments.yaml': manifest });
    const mod = new KubernetesModule();
    const result = createResult();
    await mod.run(result, { projectRoot });

    expect(result.failed()).toHaveLength(1);
    expect(result.failed()[0].name).toBe('k8s:run-as-root:comments.yaml:12');

    const summary = result.checks.find((c) => c.name === 'k8s:summary');
    expect(summary.passed).toBe(true);
    expect(summary.details.message).toBe('Kubernetes scan: 1 file(s), 1 issue(s)');
  });
});
