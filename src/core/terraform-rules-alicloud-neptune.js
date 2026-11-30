'use strict';

/** Alicloud (OSS, RDS, security groups) and AWS Neptune Terraform rules. */

const { attr, toList, portSpecCovers, hit } = require('./terraform-rule-helpers');

const PUBLIC_OSS_ACLS = new Set(['public-read', 'public-read-write']);
const WORLD_IPS = new Set(['0.0.0.0', '0.0.0.0/0']);

function ossBucket(res, env) {
  const acl = attr(res, 'acl', env);
  if (typeof acl.value !== 'string' || !PUBLIC_OSS_ACLS.has(acl.value)) return [];
  return [hit('alicloud-oss-public-acl', acl.line, `OSS bucket has public ACL \`${acl.value}\` — anyone on the internet can read (and maybe write) objects`,
    'Use `acl = "private"` and serve public content through a CDN with origin access.')];
}

function rdsInstance(res, env) {
  const ips = attr(res, 'security_ips', env);
  if (!toList(ips.value).some((ip) => WORLD_IPS.has(ip.trim()))) return [];
  return [hit('alicloud-rds-open-security-ips', ips.line, 'RDS `security_ips` allows 0.0.0.0 / 0.0.0.0/0 — the database is open to the internet',
    'List only application CIDRs in security_ips.')];
}

function securityGroupRule(res, env) {
  if (String(attr(res, 'type', env).value).toLowerCase() !== 'ingress') return [];
  const cidr = attr(res, 'cidr_ip', env);
  const policy = attr(res, 'policy', env).value;
  if (!WORLD_IPS.has(String(cidr.value)) || (policy !== undefined && String(policy).toLowerCase() !== 'accept')) return [];
  const proto = String(attr(res, 'ip_protocol', env).value).toLowerCase();
  if (proto !== 'tcp' && proto !== 'all') return [];
  const range = String(attr(res, 'port_range', env).value);
  const allPorts = range === '-1/-1' || proto === 'all';
  const ssh = portSpecCovers(range, 22, '/');
  const rdp = portSpecCovers(range, 3389, '/');
  if (!allPorts && !ssh && !rdp) return [];
  return [hit('alicloud-sg-open-admin', cidr.line, 'Security group rule allows 0.0.0.0/0 to SSH (22) / RDP (3389) or all ports — administrative ports are open to the internet',
    'Restrict cidr_ip to a bastion / VPN range.')];
}

function neptuneCluster(res, env) {
  const out = [];
  const restored = res.attrs.has('snapshot_identifier') || res.attrs.has('replication_source_identifier');
  const enc = attr(res, 'storage_encrypted', env);
  if (enc.value === false || (!enc.found && !restored)) {
    out.push(hit('aws-neptune-unencrypted', enc.found ? enc.line : res.startLine,
      'Neptune cluster storage is not encrypted (`storage_encrypted` is false or unset) — graph data is stored in plaintext',
      'Set `storage_encrypted = true` with a `kms_key_arn`.'));
  }
  const iam = attr(res, 'iam_database_authentication_enabled', env);
  if (iam.value === false || !iam.found) {
    out.push(hit('aws-neptune-no-iam-auth', iam.found ? iam.line : res.startLine,
      'Neptune cluster does not enable IAM database authentication — access relies on network position alone',
      'Set `iam_database_authentication_enabled = true`.'));
  }
  return out;
}

const RULES = {
  alicloud_oss_bucket: ossBucket,
  alicloud_oss_bucket_acl: ossBucket,
  alicloud_db_instance: rdsInstance,
  alicloud_security_group_rule: securityGroupRule,
  aws_neptune_cluster: neptuneCluster,
};

module.exports = { RULES };
