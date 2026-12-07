/**
 * Kubernetes Module — manifest security + reliability scanner.
 *
 * Every K8s cluster gets the same classes of bug: a forgotten
 * `privileged: true`, a pod with no CPU limit eating the node, an image
 * pinned to `:latest`, a LoadBalancer service accidentally exposed to
 * the internet. This module walks every YAML file in the repo that
 * looks like a Kubernetes manifest (contains `apiVersion:` + `kind:`)
 * and applies line-heuristic rules across workloads, services,
 * RBAC, and secrets.
 *
 * Excluded: `.github/` (CI workflows — ciSecurity's job), `node_modules/`.
 *
 * Rules:
 *
 *   error:   privileged: true
 *   error:   hostNetwork: true / hostPID: true / hostIPC: true
 *   error:   allowPrivilegeEscalation: true
 *   error:   runAsUser: 0     (explicit root)
 *   error:   image: <name>:latest  (or tagless)
 *   error:   hostPath volume mounting /var/run/docker.sock or /
 *   error:   Secret.stringData / data containing a plaintext-looking cred
 *   warning: capabilities.add contains SYS_ADMIN / NET_ADMIN / NET_RAW / ALL
 *   warning: service type LoadBalancer without loadBalancerSourceRanges
 *   warning: env: { value: <long base64-ish> } with NAME matching *TOKEN/*SECRET/*KEY
 *   warning: container missing resources.limits
 *   warning: container missing readinessProbe + livenessProbe
 *   info:    no explicit runAsNonRoot: true at pod or container level
 *   info:    no readOnlyRootFilesystem: true
 *
 * Pattern-keyed check names feed the memory module's fix-pattern engine.
 *
 * TODO(gluecron): Gluecron's pipeline-runner YAML may grow a `kind:`
 * schema — when it does, extend discovery to cover it.
 */

const fs = require('fs');
const { repoRelative } = require('../core/repo-path');
const { stripYamlComment } = require('../core/k8s-yaml-parse');
const BaseModule = require('./base-module');

// Excludes beyond BaseModule._collectFiles' defaults (KI #104).
const EXTRA_EXCLUDES = ['.terraform'];

// Don't re-scan CI workflow files — that's ciSecurity's domain.
const SKIPPED_DIRS = ['.github/workflows'];

const DANGEROUS_CAPS = new Set(['SYS_ADMIN', 'NET_ADMIN', 'NET_RAW', 'ALL', 'SYS_PTRACE']);
const POLICY_KINDS = new Set(['CustomResourceDefinition', 'PodSecurityPolicy', 'ClusterPolicy', 'Policy', 'ConstraintTemplate']);
const INTERNAL_LB_RE = /(?:^|[\s,{])["']?(?:(?:service\.beta\.kubernetes\.io\/)?aws-load-balancer-internal["']?\s*:\s*["']?(?:true|0\.0\.0\.0\/0)|(?:service\.beta\.kubernetes\.io\/)?aws-load-balancer-scheme["']?\s*:\s*["']?internal|(?:service\.beta\.kubernetes\.io\/)?(?:azure-load-balancer-internal|oci-load-balancer-internal|openstack-internal-load-balancer)["']?\s*:\s*["']?true|(?:networking\.gke\.io|cloud\.google\.com)\/load-balancer-type["']?\s*:\s*["']?internal|oci\.oraclecloud\.com\/load-balancer-internal["']?\s*:\s*["']?true|service\.beta\.kubernetes\.io\/alibaba-cloud-loadbalancer-address-type["']?\s*:\s*["']?intranet)["']?(?=\s*(?:[,}#]|$))/im;
const PLACEHOLDER_SECRET_RE = /^(?:placeholder|change[_-]?me|your[_-]|example[_-]|dummy[_-]|sample[_-]|replace[_-]|insert[_-]|todo[_-]|fake[_-]|mock[_-]|test[_-]|client_secret_value|my[_-]?secret|somerandom|xxx+|0{8,}|1{8,})/i;
const HELM_LINE_RE = /^\s*\{\{-?/;

const BLOCK_SCALAR_RE = /(?::|^\s*-)\s+[|>][-+0-9]*\s*(?:#.*)?$/;

function docRanges(lines, data) {
  const ranges = [];
  let start = 0;
  const pushDoc = (end) => {
    let kind = null;
    for (let k = start; k < end; k += 1) {
      const m = !data.has(k) && lines[k].match(/^\s*kind\s*:\s*([A-Za-z]+)/);
      if (m) { kind = m[1]; break; }
    }
    ranges.push({ start, end, kind });
  };
  for (let i = 0; i < lines.length; i += 1) {
    if (!data.has(i) && /^---\s*(?:#.*)?$/.test(lines[i])) { if (i > start) pushDoc(i); start = i + 1; }
  }
  if (start < lines.length) pushDoc(lines.length);
  return ranges;
}

function parentKeyIndent(lines, idx, limit, minStart, data) {
  for (let k = idx - 1; k >= minStart; k -= 1) {
    const t = data.has(k) ? '' : lines[k].trim();
    if (!t || t.startsWith('#') || HELM_LINE_RE.test(lines[k])) continue;
    const ind = lines[k].length - lines[k].trimStart().length;
    if (ind < limit) return { line: lines[k], indent: ind, index: k };
  }
  return null;
}

function isUnderCapabilitiesAdd(lines, i, itemIndent, docStart, data) {
  let addLine = null;
  for (let j = i - 1; j >= docStart; j -= 1) {
    const t = data.has(j) ? '' : lines[j].trim();
    if (!t || t.startsWith('#') || HELM_LINE_RE.test(lines[j])) continue;
    const ind = lines[j].length - lines[j].trimStart().length;
    if (t.startsWith('-') && ind >= itemIndent) continue;
    if (ind <= itemIndent) { if (/^\s*add\s*:/.test(lines[j])) addLine = { indent: ind, index: j }; break; }
  }
  const parent = addLine && parentKeyIndent(lines, addLine.index, addLine.indent, docStart, data);
  return Boolean(parent && /^\s*(?:-\s+)?capabilities\s*:/.test(parent.line));
}

/**
 * Indices of lines that are the body of a YAML block scalar (`key: |`, `- >-`):
 * text there is data (a ConfigMap script, an embedded manifest), never structure.
 * The body is every following line indented deeper than the key (blank lines included).
 */
function blockScalarBodies(lines) {
  const body = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    if (body.has(i) || lines[i].trimStart().startsWith('#') || !BLOCK_SCALAR_RE.test(stripYamlComment(lines[i]))) continue;
    const dash = /^(\s*)-(\s+)(?![|>])/.exec(lines[i]); // `- key: |`; a bare `- |` is keyed by the dash itself
    const keyIndent = dash ? dash[1].length + 1 + dash[2].length : lines[i].length - lines[i].trimStart().length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const indent = lines[j].length - lines[j].trimStart().length;
      if (lines[j].trim() && indent <= keyIndent) break;
      body.add(j);
    }
  }
  return body;
}

class KubernetesModule extends BaseModule {
  constructor() {
    super('kubernetes', 'Kubernetes Manifest Security — privileged pods, host namespaces, :latest images, missing limits/probes, dangerous caps');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const files = this._findManifests(projectRoot);

    if (files.length === 0) {
      result.addCheck('k8s:no-files', true, {
        severity: 'info',
        message: 'No Kubernetes manifests found — skipping',
      });
      return;
    }

    result.addCheck('k8s:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} Kubernetes manifest(s)`,
    });

    let totalIssues = 0;
    for (const file of files) {
      totalIssues += this._scanFile(file, projectRoot, result);
    }

    result.addCheck('k8s:summary', true, {
      severity: 'info',
      message: `Kubernetes scan: ${files.length} file(s), ${totalIssues} issue(s)`,
    });
  }

  _findManifests(projectRoot) {
    // Shared walk replaced a private readdir sweep so --diff scans shrink the file set (KI #104).
    return this._collectFiles(projectRoot, ['.yaml', '.yml'], EXTRA_EXCLUDES).filter((full) => {
      const rel = repoRelative(projectRoot, full);
      if (SKIPPED_DIRS.some((p) => rel.startsWith(p + '/'))) return false;
      return this._looksLikeManifest(full);
    });
  }

  _looksLikeManifest(file) {
    try {
      const content = fs.readFileSync(file, 'utf-8');
      // Must contain both apiVersion: and kind:
      return /^\s*apiVersion\s*:/m.test(content) && /^\s*kind\s*:/m.test(content);
    } catch {
      return false;
    }
  }

  _scanFile(file, projectRoot, result) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      return 0;
    }

    const rel = repoRelative(projectRoot, file);
    const lines = content.split(/\r?\n/);
    const data = blockScalarBodies(lines);
    const docs = docRanges(lines, data);
    const docFor = (idx) => docs.find((d) => idx >= d.start && idx < d.end) || { start: 0, end: lines.length, kind: null };
    let issues = 0;

    let kind = null;
    const kindMatch = content.match(/^\s*kind\s*:\s*([A-Za-z]+)/m);
    if (kindMatch) kind = kindMatch[1];

    // Track whether we saw a container-level resources block with limits /
    // probes so we can flag "container has no limits" at the end.
    const containerDiagnostics = this._analyseContainers(content, lines, data, docs);

    for (let i = 0; i < lines.length; i += 1) {
      if (data.has(i)) continue;
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const doc = docFor(i);
      const docKind = doc.kind || kind;

      // 1. privileged: true
      if (/^\s*privileged\s*:\s*true\b/.test(line)) {
        issues += this._flag(result, `k8s:privileged:${rel}:${i + 1}`, {
          severity: 'error',
          file: rel,
          line: i + 1,
          kind,
          message: '`privileged: true` — container can access all host devices and kernel capabilities; equivalent to root on the node',
          suggestion: 'Remove privileged:true. Grant only the specific capabilities you need via `capabilities.add`.',
        });
      }

      // 2. host namespaces
      for (const key of ['hostNetwork', 'hostPID', 'hostIPC']) {
        const re = new RegExp(`^\\s*${key}\\s*:\\s*true\\b`);
        if (re.test(line)) {
          issues += this._flag(result, `k8s:${key.toLowerCase()}:${rel}:${i + 1}`, {
            severity: 'error',
            file: rel,
            line: i + 1,
            kind,
            message: `\`${key}: true\` — shares the node's namespace; container compromise escalates to the host`,
            suggestion: `Set \`${key}: false\` (or omit) unless this is a deliberate infra workload (e.g. kube-proxy, CNI).`,
          });
        }
      }

      // 3. allowPrivilegeEscalation: true
      if (/^\s*allowPrivilegeEscalation\s*:\s*true\b/.test(line)) {
        issues += this._flag(result, `k8s:privilege-escalation:${rel}:${i + 1}`, {
          severity: 'error',
          file: rel,
          line: i + 1,
          kind,
          message: '`allowPrivilegeEscalation: true` — setuid binaries can gain more privileges than the parent process',
          suggestion: 'Set `allowPrivilegeEscalation: false`. Default in Pod Security Standards "restricted".',
        });
      }

      // 4. runAsUser: 0 (root)
      if (/^\s*runAsUser\s*:\s*0\b/.test(line)) {
        issues += this._flag(result, `k8s:run-as-root:${rel}:${i + 1}`, {
          severity: 'error',
          file: rel,
          line: i + 1,
          kind,
          message: '`runAsUser: 0` — container runs as root',
          suggestion: 'Set a non-zero UID (e.g. runAsUser: 1000) and ensure the image supports it.',
        });
      }

      // 5. image tag check
      const imgLine = stripYamlComment(trimmed).trim();
      const imgMatch = imgLine.match(/^image\s*:\s*["']?([^\s"']+)["']?/);
      if (imgMatch) {
        const img = imgMatch[1];
        const imgVal = imgLine.slice(imgLine.indexOf(':') + 1).trim();
        // Skip YAML anchors/aliases (&image, *image), null/empty markers,
        // Helm/Kustomize/envsubst template expressions, and HTTP(S) icon URLs.
        const isNonImageRef = /^[&*#|>~]/.test(img)
          || img === '{}' || img === '[]' || img === 'null'
          || /\{\{|\$|<%|%%/.test(imgVal)
          || /^https?:\/\//i.test(img);
        if (isNonImageRef || img.includes('@sha256:')) {
          // Template, YAML anchor/alias, non-container URL, or SHA-pinned — good
        } else {
          // Split host/path from tag; only accept tags if ':' present in the
          // last path segment (not the host:port).
          const lastSlash = img.lastIndexOf('/');
          const afterSlash = lastSlash >= 0 ? img.slice(lastSlash + 1) : img;
          const colonIdx = afterSlash.indexOf(':');
          const tag = colonIdx >= 0 ? afterSlash.slice(colonIdx + 1) : '';
          if (!tag || tag === 'latest') {
            issues += this._flag(result, `k8s:image-tag:${rel}:${i + 1}`, {
              severity: 'error',
              file: rel,
              line: i + 1,
              kind,
              message: `image \`${img}\` ${tag ? 'uses :latest' : 'is untagged'} — non-reproducible deploys; a `
                + 'rollback cannot guarantee the same binary',
              suggestion: 'Pin to a digest (`image: repo@sha256:...`) or an immutable tag (`image: repo:v1.2.3`).',
            });
          }
        }
      }

      // 6. hostPath mounting /var/run/docker.sock or /
      if (/^\s*path\s*:\s*["']?(\/var\/run\/docker\.sock|\/)["']?\s*$/.test(line)) {
        // Quick look-back: are we inside a hostPath volume?
        const lookback = lines.slice(Math.max(0, i - 4), i).join('\n');
        if (/hostPath\s*:/.test(lookback)) {
          issues += this._flag(result, `k8s:dangerous-host-mount:${rel}:${i + 1}`, {
            severity: 'error',
            file: rel,
            line: i + 1,
            kind,
            message: 'hostPath mount of the Docker socket or filesystem root — container compromise = node/cluster takeover',
            suggestion: 'Never mount /var/run/docker.sock into a workload. Use a purpose-built API (e.g. for image building, use Kaniko/Buildah).',
          });
        }
      }

      // 7. capabilities.add with dangerous caps (must be under `capabilities.add:`, never `drop:`)
      if (!POLICY_KINDS.has(docKind)) {
        const addedCaps = [];
        const capItem = line.match(/^(\s*)-\s+["']?([A-Z_]+)["']?\s*(?:#.*)?$/);
        if (capItem && DANGEROUS_CAPS.has(capItem[2]) && isUnderCapabilitiesAdd(lines, i, capItem[1].length, doc.start, data)) {
          addedCaps.push(capItem[2]);
        }
        const flowAdd = line.match(/^(\s*)add\s*:\s*\[([^\]]+)\]/);
        if (flowAdd) {
          const parent = parentKeyIndent(lines, i, flowAdd[1].length, doc.start, data);
          if (parent && /^\s*(?:-\s+)?capabilities\s*:/.test(parent.line)) {
            for (const rawCap of flowAdd[2].split(',')) {
              const cap = rawCap.trim().replace(/^["']|["']$/g, '');
              if (DANGEROUS_CAPS.has(cap)) addedCaps.push(cap);
            }
          }
        }
        for (const cap of addedCaps) {
          issues += this._flag(result, `k8s:dangerous-cap:${cap}:${rel}:${i + 1}`, {
            severity: 'warning', file: rel, line: i + 1, kind: docKind,
            message: `capabilities.add includes \`${cap}\` — expansive privilege; container can act as root on specific subsystems`,
            suggestion: `Drop ${cap}. Start from \`drop: [ALL]\` and add only the minimal caps you can prove you need.`,
          });
        }
      }

      // 8. service type LoadBalancer without source ranges (Service docs only; excludes internal-only LBs)
      if (/^\s*type\s*:\s*LoadBalancer\b/.test(line) && (docKind === 'Service' || docKind === 'List' || docKind === 'Template')) {
        let scopeStart = doc.start;
        let scopeEnd = doc.end;
        if (docKind === 'List' || docKind === 'Template') {
          for (let k = i - 1; k >= doc.start; k -= 1) if (/^\s*-\s+apiVersion\s*:/.test(lines[k])) { scopeStart = k; break; }
          for (let k = i + 1; k < doc.end; k += 1) if (/^\s*-\s+apiVersion\s*:/.test(lines[k])) { scopeEnd = k; break; }
        }
        const scopeText = lines.slice(scopeStart, scopeEnd).filter((l) => !/^\s*#/.test(l)).join('\n');
        const isSvc = docKind === 'Service' || /^\s*(?:-\s+)?kind\s*:\s*Service\b/m.test(scopeText);
        if (isSvc && !/\bloadBalancerSourceRanges\b/.test(scopeText) && !INTERNAL_LB_RE.test(scopeText)) {
          issues += this._flag(result, `k8s:lb-open-world:${rel}:${i + 1}`, {
            severity: 'warning', file: rel, line: i + 1, kind: docKind,
            message: 'Service type LoadBalancer without `loadBalancerSourceRanges` — exposes the service to the entire internet',
            suggestion: 'Add `loadBalancerSourceRanges: [<your-CIDRs>]` or front the service with an Ingress + WAF.',
          });
        }
      }

      // 9. inline secret in env value
      const envMatch = line.match(/^(\s*)(?:-\s+)?name\s*:\s*["']?([A-Z_][A-Z0-9_]*)["']?\s*$/);
      if (envMatch && /(?:TOKEN|SECRET|PASSWORD|API_KEY|APIKEY)$/i.test(envMatch[2])) {
        const envIndent = envMatch[1].length;
        // Peek next few lines inside the same env item for `value: <long>`
        for (let j = i + 1; j < Math.min(i + 4, doc.end); j += 1) {
          if (data.has(j)) break;
          const t = lines[j].trim();
          if (!t || t.startsWith('#')) continue;
          const ind = lines[j].length - lines[j].trimStart().length;
          if (ind < envIndent || t.startsWith('-') || /^valueFrom\s*:/.test(t)) break;
          const v = lines[j].match(/^\s*value\s*:\s*["']?([A-Za-z0-9+/=._-]{16,})["']?\s*(?:#.*)?$/);
          if (v) {
            const val = v[1];
            if (val.startsWith('/') || val.startsWith('./') || val.startsWith('.Values.') || PLACEHOLDER_SECRET_RE.test(val)) break;
            issues += this._flag(result, `k8s:inline-secret:${rel}:${j + 1}`, {
              severity: 'warning',
              file: rel,
              line: j + 1,
              kind: docKind,
              message: `env var \`${envMatch[2]}\` set via \`value:\` with credential-shaped string — plain-text secret in the manifest`,
              suggestion: 'Use `valueFrom: { secretKeyRef: { name: ..., key: ... } }` so the value lives in a Secret, not the workload spec.',
            });
            break;
          }
        }
      }
    }

    // Aggregate container diagnostics (one flag per container, not per line).
    for (const c of containerDiagnostics) {
      if (!c.hasLimits) {
        issues += this._flag(result, `k8s:no-limits:${rel}:${c.line}`, {
          severity: 'warning',
          file: rel,
          line: c.line,
          kind,
          container: c.name,
          message: `container "${c.name}" has no \`resources.limits\` — a runaway pod can starve the node`,
          suggestion: 'Set `resources.limits.cpu` and `resources.limits.memory`. Start with 2x your observed p99 usage.',
        });
      }
      if (!c.hasReadinessProbe && !c.hasLivenessProbe) {
        issues += this._flag(result, `k8s:no-probes:${rel}:${c.line}`, {
          severity: 'warning',
          file: rel,
          line: c.line,
          kind,
          container: c.name,
          message: `container "${c.name}" has no readiness/liveness probes — rolling deploys cannot tell healthy from broken`,
          suggestion: 'Add `readinessProbe` (controls traffic) and `livenessProbe` (restarts stuck containers).',
        });
      }
    }

    return issues;
  }

  /**
   * Lightweight YAML-indent container walker. We look for lines that match
   * `- name: <foo>` whose indent level indicates a container in a spec's
   * containers: list, then collect the keys nested under it until the next
   * same-or-lesser-indent sibling.
   */
  _analyseContainers(content, lines, data = blockScalarBodies(lines), docs = docRanges(lines, data)) {
    const results = [];
    const docFor = (idx) => docs.find((d) => idx >= d.start && idx < d.end) || { start: 0, end: lines.length, kind: null };
    for (let i = 0; i < lines.length; i += 1) {
      const m = data.has(i) ? null : lines[i].match(/^(\s*)containers\s*:\s*(?:#.*)?$/);
      const doc = m && docFor(i);
      if (!m || POLICY_KINDS.has(doc.kind)) continue;
      const baseIndent = m[1].length;
      let seqIndent = null;
      for (let j = i + 1; j < doc.end; j += 1) {
        const l = lines[j], t = l.trim();
        if (!t || t.startsWith('#') || data.has(j) || HELM_LINE_RE.test(l)) continue;
        const ind = l.length - l.trimStart().length;
        if (ind < baseIndent || (ind === baseIndent && !/^-\s*/.test(t))) break;
        if (seqIndent === null) { if (!/^-(?:\s|$)/.test(t)) break; seqIndent = ind; }
        if (ind < seqIndent || (ind === seqIndent && !/^-(?:\s|$)/.test(t))) break;
        if (ind !== seqIndent || !/^-(?:\s|$)/.test(t)) continue;
        const inlineKey = l.match(/^(\s*-\s+)[^#\s]/), inlineName = l.match(/^\s*-\s+name\s*:\s*["']?([^"'\s#]+)["']?/);
        const c = { name: inlineName ? inlineName[1] : 'unnamed', line: j + 1, hasImage: /^\s*-\s+image\s*:/.test(l), hasLimits: /^\s*-\s+resources\s*:\s*\{\{/.test(l), hasReadinessProbe: /^\s*-\s+readinessProbe\s*:/.test(l), hasLivenessProbe: /^\s*-\s+livenessProbe\s*:/.test(l) };
        let bodyPropIndent = inlineKey ? inlineKey[1].length : null, inResourcesIndent = /^\s*-\s+resources\s*:\s*(?:#.*)?$/.test(l) ? bodyPropIndent : null, k = j + 1;
        for (; k < doc.end; k += 1) {
          const ll = lines[k], lt = ll.trim();
          if (!lt || lt.startsWith('#') || data.has(k)) continue;
          const lind = ll.length - ll.trimStart().length;
          if (HELM_LINE_RE.test(ll)) { if (inResourcesIndent !== null && !/^\s*\{\{-?\s*end\b/.test(ll)) c.hasLimits = true; continue; }
          if (lind <= seqIndent) break;
          if (bodyPropIndent === null) bodyPropIndent = lind;
          if (inResourcesIndent !== null && lind <= inResourcesIndent) inResourcesIndent = null;
          if (lind === bodyPropIndent) {
            const nm = ll.match(/^\s*name\s*:\s*["']?([^"'\s#]+)["']?/);
            if (nm && c.name === 'unnamed') c.name = nm[1];
            if (/^\s*image\s*:/.test(ll)) c.hasImage = true;
            if (/^\s*resources\s*:\s*\{\{/.test(ll)) c.hasLimits = true;
            else if (/^\s*resources\s*:\s*(?:#.*)?$/.test(ll)) inResourcesIndent = lind;
          }
          if (/^\s*limits\s*:/.test(ll)) c.hasLimits = true;
          if (/^\s*readinessProbe\s*:/.test(ll)) c.hasReadinessProbe = true;
          if (/^\s*livenessProbe\s*:/.test(ll)) c.hasLivenessProbe = true;
        }
        if (c.hasImage) results.push(c);
        j = k - 1;
      }
    }
    return results;
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = KubernetesModule;
