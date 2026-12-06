'use strict';

/** GCP Terraform rules: public storage IAM, Cloud SQL exposure, GKE posture, world-open firewall. */

const { evalHclExpr } = require('./ast-hcl');
const { attr, blocksOf, firstBlock, hasDynamic, toList, exposedAdminPort, hit, isWorldCidr } = require('./terraform-rule-helpers');

const PUBLIC_MEMBERS = new Set(['allUsers', 'allAuthenticatedUsers']);
const SECURE_SSL_MODES = new Set(['ENCRYPTED_ONLY', 'TRUSTED_CLIENT_CERTIFICATE_REQUIRED']);

function isPureInterpolation(s) {
  let i = 0;
  while (i < s.length) {
    if (s[i] !== '$' || s[i + 1] !== '{') return false;
    let depth = 1;
    i += 2;
    while (i < s.length && depth > 0) {
      if (s[i] === '$' && s[i + 1] === '{') { depth += 1; i += 2; }
      else if (s[i] === '}') { depth -= 1; i += 1; }
      else { i += 1; }
    }
    if (depth !== 0) return false;
  }
  return s.length > 0;
}

function storagePublic(res, env) {
  const members = attr(res, 'members', env);
  const member = attr(res, 'member', env);
  const bad = toList(members.value).concat(toList(member.value)).find((m) => PUBLIC_MEMBERS.has(m));
  if (!bad) return [];
  return [hit('gcp-storage-public-iam', members.found ? members.line : member.line,
    `GCS bucket IAM grants access to \`${bad}\` — anyone on the internet (or any Google account) can use this bucket`,
    'Grant the role to named principals (group:, serviceAccount:) instead of allUsers / allAuthenticatedUsers.')];
}

function sqlInstance(res, env) {
  const out = [];
  const settings = firstBlock(res, 'settings');
  const ipc = settings && firstBlock(settings, 'ip_configuration');
  if (!ipc) return out;
  for (const net of blocksOf(ipc, 'authorized_networks')) {
    if (isWorldCidr(attr(net, 'value', env).value)) {
      out.push(hit('gcp-sql-open-network', net.startLine,
        'Cloud SQL authorized network `0.0.0.0/0` — the database accepts connections from the whole internet',
        'Restrict authorized_networks to known CIDRs or use a private network with the Cloud SQL Auth Proxy.'));
    }
  }
  const publicIp = attr(ipc, 'ipv4_enabled', env);
  if (publicIp.value === true && !ipc.attrs.has('private_network')) {
    out.push(hit('gcp-sql-public-ip', publicIp.line,
      'Cloud SQL instance has `ipv4_enabled = true` and no `private_network` — it is reachable on a public IP',
      'Set `ipv4_enabled = false` and attach a `private_network`.'));
  }
  const requireSsl = attr(ipc, 'require_ssl', env);
  const sslMode = attr(ipc, 'ssl_mode', env);
  const sslModeAllowsUnencrypted = sslMode.value === 'ALLOW_UNENCRYPTED_AND_ENCRYPTED';
  const sslModeSupersedes = sslMode.found && sslMode.value !== null
    && (SECURE_SSL_MODES.has(sslMode.value) || sslMode.value === undefined);
  if (sslModeAllowsUnencrypted || (requireSsl.value === false && !sslModeSupersedes)) {
    out.push(hit('gcp-sql-no-ssl', sslModeAllowsUnencrypted ? sslMode.line : requireSsl.line,
      'Cloud SQL accepts unencrypted connections (`require_ssl = false` / `ssl_mode = ALLOW_UNENCRYPTED_AND_ENCRYPTED`)',
      'Set `require_ssl = true` or `ssl_mode = "ENCRYPTED_ONLY"`.'));
  }
  return out;
}

function gkeCluster(res, env) {
  const out = [];
  const abac = attr(res, 'enable_legacy_abac', env);
  if (abac.value === true) {
    out.push(hit('gcp-gke-legacy-abac', abac.line, 'GKE cluster enables legacy ABAC (`enable_legacy_abac = true`) — authorization bypasses RBAC',
      'Remove `enable_legacy_abac` (default false) and use RBAC.'));
  }
  const auth = firstBlock(res, 'master_auth');
  const user = auth && attr(auth, 'username', env);
  if (user && typeof user.value === 'string' && user.value !== '') {
    const trimmed = user.value.trim();
    let resolved = user.value;
    if (isPureInterpolation(trimmed)) {
      const ref = /^\$\{\s*((?:var|local)\.[A-Za-z_][A-Za-z0-9_-]*)\s*\}$/.exec(trimmed);
      resolved = ref ? evalHclExpr(ref[1], env) : undefined;
    }
    if (typeof resolved === 'string' && resolved !== '') {
      out.push(hit('gcp-gke-basic-auth', user.line, 'GKE master_auth sets a basic-auth `username` — static password access to the Kubernetes API',
        'Remove `username`/`password` from master_auth and use IAM or client certificates.'));
    }
  }
  const priv = firstBlock(res, 'private_cluster_config');
  const nodes = priv && attr(priv, 'enable_private_nodes', env);
  const noPrivate = priv ? nodes.value === false : !hasDynamic(res);
  if (noPrivate) {
    out.push(hit('gcp-gke-public-nodes', priv ? nodes.line : res.startLine,
      'GKE cluster nodes are not private (`enable_private_nodes` is false or `private_cluster_config` is missing) — nodes get public IPs',
      'Add `private_cluster_config { enable_private_nodes = true }`.'));
  }
  const man = firstBlock(res, 'master_authorized_networks_config');
  const open = man && blocksOf(man, 'cidr_blocks').find((c) => isWorldCidr(attr(c, 'cidr_block', env).value));
  if (open) {
    out.push(hit('gcp-gke-open-master', open.startLine, 'GKE master authorized network `0.0.0.0/0` — the Kubernetes API is open to the internet',
      'Limit master_authorized_networks_config to trusted CIDRs.'));
  }
  return out;
}

function firewall(res, env) {
  const dir = attr(res, 'direction', env).value;
  if ((typeof dir === 'string' && dir.toUpperCase() === 'EGRESS') || attr(res, 'disabled', env).value === true) return [];
  const src = attr(res, 'source_ranges', env);
  if (!isWorldCidr(src.value)) return [];
  for (const allow of blocksOf(res, 'allow')) {
    const proto = String(attr(allow, 'protocol', env).value || '').toLowerCase();
    if (proto !== 'tcp' && proto !== 'all') continue;
    const ports = attr(allow, 'ports', env);
    const exposed = proto === 'all' || !ports.found ? { label: 'SSH/RDP (all ports)' } : exposedAdminPort(ports.value);
    if (exposed) {
      return [hit('gcp-firewall-open-admin', src.line,
        `Firewall allows ingress from 0.0.0.0/0 to ${exposed.label} — administrative ports are open to the internet`,
        'Restrict source_ranges to a bastion / IAP range (35.235.240.0/20) and expose only required ports.')];
    }
  }
  return [];
}

const RULES = {
  google_storage_bucket_iam_binding: storagePublic,
  google_storage_bucket_iam_member: storagePublic,
  google_sql_database_instance: sqlInstance,
  google_container_cluster: gkeCluster,
  google_compute_firewall: firewall,
};

module.exports = { RULES };
