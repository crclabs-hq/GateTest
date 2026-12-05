/**
 * Terraform / IaC Security Module — cloud-misconfig scanner.
 *
 * Every week someone's S3 bucket is on the front page. This module scans
 * Terraform (`.tf`, `.tf.json`), Terragrunt (`.hcl`), and Pulumi YAML
 * files for the top classes of preventable cloud misconfiguration. No
 * Terraform install required — pure HCL text heuristics, zero deps.
 *
 * Rules (HCL-aware line heuristics):
 *
 *   error:   AWS S3 bucket with public-read / public-read-write ACL
 *   error:   AWS S3 public access block set to false
 *   error:   Security group ingress from 0.0.0.0/0 on port 22 / 3389 / 3306 / 5432 / 6379 / 27017
 *   error:   RDS / EBS / S3 with `encrypted = false` or unset where Terraform default is unsafe
 *   error:   Resource `*_policy` with `"Principal": "*"` and `"Effect": "Allow"` (IAM wildcard)
 *   error:   IAM role / policy document trusting GitHub's OIDC provider for any repository (`:sub` missing, `*`, `repo:*`)
 *   error:   Hardcoded AWS access-key / private-key / long-bearer in `.tf` or `.tfvars`
 *   warning: Cloud-init / user_data containing `curl | sh` or inline credentials
 *   warning: Resource missing explicit tags block (compliance / cost-allocation)
 *   warning: Publicly exposed IAM user / access_key resource (prefer roles)
 *   info:    `local_file` with 0777 or 0666 permissions (overly permissive)
 *
 * Pattern-keyed check names (`terraform:public-bucket:<rel>:<line>` etc.)
 * so the memory module's fix-pattern engine clusters fixes over time.
 *
 * TODO(gluecron): Gluecron pipeline YAML can run `terraform plan` in a
 * job — when it does, we can also diff-mode-scan the plan JSON for
 * changes that introduce unsafe state, not just the source.
 */

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { oidcTrustIssues, GH_OIDC } = require('../core/oidc-trust');
const {
  parseTerraformAst,
  getAttrValue,
  hasWildcardAllowStatement,
  isWorldCidr,
} = require('../core/ast-hcl');

const { scanMultiCloud } = require('../core/terraform-multicloud-rules');
const { directoryContext } = require('../core/terraform-absent-defaults');

// Excludes beyond BaseModule._collectFiles' defaults (KI #104).
const EXTRA_EXCLUDES = ['.terraform'];

const TF_EXTENSIONS = new Set(['.tf', '.tfvars', '.hcl']);
// `.json` is only collected so `*.tf.json` can be picked out by filename.
const COLLECT_EXTENSIONS = [...TF_EXTENSIONS, '.json'];

// Ports that should never be open to 0.0.0.0/0 without a very good reason.
const DANGER_PORTS = new Map([
  [22,    { id: 'ssh', label: 'SSH' }],
  [3389,  { id: 'rdp', label: 'RDP' }],
  [3306,  { id: 'mysql', label: 'MySQL' }],
  [5432,  { id: 'postgres', label: 'Postgres' }],
  [6379,  { id: 'redis', label: 'Redis' }],
  [27017, { id: 'mongodb', label: 'MongoDB' }],
  [9200,  { id: 'elasticsearch', label: 'Elasticsearch' }],
  [9300,  { id: 'elasticsearch-transport', label: 'Elasticsearch transport' }],
  [5984,  { id: 'couchdb', label: 'CouchDB' }],
  [11211, { id: 'memcached', label: 'Memcached' }],
]);

const SECRET_PATTERNS = [
  { name: 'aws-key',       pattern: /AKIA[0-9A-Z]{16}/ },
  { name: 'aws-secret',    pattern: /aws_secret_access_key\s*=\s*"[A-Za-z0-9+/]{40}"/ },
  { name: 'private-key',   pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'generic-token', pattern: /(?:token|secret|password|api_key)\s*=\s*"[A-Za-z0-9+/_-]{20,}"/i },
];

class TerraformModule extends BaseModule {
  constructor() {
    super('terraform', 'Terraform / IaC Security — public buckets, wildcard ingress, hardcoded secrets, missing encryption, IAM wildcards');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const files = this._findTfFiles(projectRoot);

    if (files.length === 0) {
      result.addCheck('terraform:no-files', true, {
        severity: 'info',
        message: 'No Terraform / IaC files found — skipping',
      });
      return;
    }

    result.addCheck('terraform:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} Terraform / IaC file(s)`,
    });

    let totalIssues = 0;
    const parsed = this._parseAll(files);
    const dirs = new Map();
    for (const [file, entry] of parsed) {
      const dir = path.dirname(file);
      dirs.set(dir, (dirs.get(dir) || []).concat(entry.ast));
    }
    const contexts = new Map([...dirs].map(([dir, asts]) => [dir, directoryContext(asts)]));
    for (const file of files) {
      totalIssues += this._scanFile(file, projectRoot, result, parsed.get(file), contexts.get(path.dirname(file)));
    }

    result.addCheck('terraform:summary', true, {
      severity: 'info',
      message: `Terraform scan: ${files.length} file(s), ${totalIssues} issue(s)`,
    });
  }

  _findTfFiles(projectRoot) {
    // Shared walk replaced a private readdir sweep so --diff scans shrink the file set (KI #104).
    return this._collectFiles(projectRoot, COLLECT_EXTENSIONS, EXTRA_EXCLUDES).filter((full) => {
      const name = path.basename(full);
      return TF_EXTENSIONS.has(path.extname(name).toLowerCase()) || /\.tf\.json$/.test(name);
    });
  }

  /** Read and parse every file once; the directory context needs all of a directory's files. */
  _parseAll(files) {
    const parsed = new Map();
    for (const file of files) {
      let content;
      try {
        content = fs.readFileSync(file, 'utf-8');
      } catch (err) {
        if (err) continue;
      }
      parsed.set(file, { content, ast: parseTerraformAst(content, /\.tf\.json$/i.test(file)) });
    }
    return parsed;
  }

  _scanFile(file, projectRoot, result, entry, ctx) {
    if (!entry) return 0;
    const { content } = entry;

    const rel = repoRelative(projectRoot, file);
    const lines = content.split(/\r?\n/);
    let issues = 0;

    const ast = entry.ast;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];

      // File-wide: hardcoded secrets (any line, .tf/.tfvars)
      for (const { name, pattern } of SECRET_PATTERNS) {
        if (pattern.test(line)) {
          issues += this._flag(result, `terraform:hardcoded-secret:${name}:${rel}:${i + 1}`, {
            severity: 'error',
            file: rel,
            line: i + 1,
            message: `Hard-coded ${name} in Terraform source — credential leaks to every git checkout and state file`,
            suggestion: 'Use `variable {}` marked `sensitive = true`, read from a secret manager, or pass via TF_VAR_<name> env var.',
          });
        }
      }

      // cloud-init / user_data curl|sh
      if (/user_data\s*=/.test(line) || /cloud-init/i.test(line)) {
        const body = lines.slice(i, Math.min(i + 40, lines.length)).join('\n');
        if (/\b(?:curl|wget)\b[^|]*\|\s*(?:sh|bash)\b/.test(body)) {
          issues += this._flag(result, `terraform:user-data-curl-pipe:${rel}:${i + 1}`, {
            severity: 'warning',
            file: rel,
            line: i + 1,
            message: 'user_data / cloud-init pipes a downloaded script to a shell — no integrity check before execution on every boot',
            suggestion: 'Bake the script into the AMI, pin a SHA-256 of the downloaded file, or use a configuration management tool.',
          });
        }
      }
    }

    // Analyse each AST resource node with resolved locals & variable defaults.
    for (const res of ast.resources) {
      issues += this._scanResource(res, ast.env, rel, result, ctx);
    }
    issues += this._scanOidcTrust(content, ast, rel, result);

    return issues;
  }

  _scanResource(res, env, rel, result, ctx) {
    let issues = 0;

    // S3 public ACL
    if (res.type === 'aws_s3_bucket' || res.type === 'aws_s3_bucket_acl') {
      const acl = getAttrValue(res, 'acl', env);
      if (typeof acl.value === 'string' && /^(public-read|public-read-write|authenticated-read)$/.test(acl.value)) {
        issues += this._flag(result, `terraform:public-bucket:${rel}:${res.startLine}`, {
          severity: 'error',
          file: rel,
          line: acl.line,
          resource: `${res.type}.${res.name}`,
          message: `S3 bucket has public ACL \`${acl.value}\` — anyone on the internet can read (and sometimes write) objects`,
          suggestion: 'Default to private. Serve public content via CloudFront with Origin Access Identity, not a public bucket.',
        });
      }
    }

    // S3 public access block with anything set to false
    if (res.type === 'aws_s3_bucket_public_access_block') {
      const guards = ['block_public_acls', 'block_public_policy', 'ignore_public_acls', 'restrict_public_buckets'];
      for (const key of guards) {
        const attr = getAttrValue(res, key, env);
        if (attr.value === false) {
          issues += this._flag(result, `terraform:public-access-block-off:${rel}:${res.startLine}`, {
            severity: 'error',
            file: rel,
            line: attr.line,
            resource: `${res.type}.${res.name}`,
            message: `\`${key} = false\` — disables an S3 safety net that prevents accidental public exposure`,
            suggestion: 'Leave all four public-access-block flags at `true` unless there is a very specific, documented reason.',
          });
          break;
        }
      }
    }

    // Security group ingress from 0.0.0.0/0 or ::/0 on dangerous ports or all-traffic (-1)
    if (res.type === 'aws_security_group' || res.type === 'aws_security_group_rule' || res.type === 'aws_vpc_security_group_ingress_rule') {
      issues += this._scanSecurityGroupIngress(res, env, rel, result);
    }

    // Encryption: RDS / EBS / EFS
    const encryptionRules = [
      { type: 'aws_db_instance',     key: 'storage_encrypted', expect: true },
      { type: 'aws_rds_cluster',     key: 'storage_encrypted', expect: true },
      { type: 'aws_ebs_volume',      key: 'encrypted',         expect: true },
      { type: 'aws_efs_file_system', key: 'encrypted',         expect: true },
    ];
    for (const rule of encryptionRules) {
      if (res.type !== rule.type) continue;
      const attr = getAttrValue(res, rule.key, env);
      if (attr.found && typeof attr.value === 'boolean') {
        if (attr.value !== rule.expect) {
          issues += this._flag(result, `terraform:unencrypted:${res.type}:${rel}:${res.startLine}`, {
            severity: 'error',
            file: rel,
            line: attr.line,
            resource: `${res.type}.${res.name}`,
            message: `${res.type} has \`${rule.key} = ${attr.value}\` — data at rest is NOT encrypted`,
            suggestion: `Set \`${rule.key} = true\`. Encryption at rest is free on AWS and mandatory under most compliance regimes.`,
          });
        }
      } else if (!attr.found) {
        issues += this._flag(result, `terraform:unencrypted-missing:${res.type}:${rel}:${res.startLine}`, {
          severity: 'warning',
          file: rel,
          line: res.startLine,
          resource: `${res.type}.${res.name}`,
          message: `${res.type} does not set \`${rule.key}\` — default may be unencrypted depending on account settings`,
          suggestion: `Explicitly set \`${rule.key} = true\` so encryption is visible in the diff and enforced regardless of account defaults.`,
        });
      }
    }

    // IAM wildcard: per-statement Effect=Allow + Principal="*" / { AWS: "*" } (heredoc JSON, jsonencode, .tf.json)
    if (/aws_iam_policy|aws_iam_role_policy|aws_s3_bucket_policy/.test(res.type)) {
      if (hasWildcardAllowStatement(res, env)) {
        issues += this._flag(result, `terraform:iam-wildcard:${rel}:${res.startLine}`, {
          severity: 'error',
          file: rel,
          line: res.startLine,
          resource: `${res.type}.${res.name}`,
          message: 'IAM policy grants `Effect: Allow` with wildcard `Principal` (`*`) — grants access to any AWS account / anonymous caller',
          suggestion: 'Pin Principal to specific AWS account IDs / roles. Use Conditions to narrow further if the intent is a named external account.',
        });
      }
    }

    // Standalone iam_user / iam_access_key resource
    if (res.type === 'aws_iam_user' || res.type === 'aws_iam_access_key') {
      issues += this._flag(result, `terraform:long-lived-iam:${res.type}:${rel}:${res.startLine}`, {
        severity: 'warning',
        file: rel,
        line: res.startLine,
        resource: `${res.type}.${res.name}`,
        message: `${res.type} — long-lived IAM credentials are the #1 leaked-cred class; prefer IAM roles + STS`,
        suggestion: 'Use IAM roles with OIDC (GitHub Actions / EKS / Lambda) or AWS SSO. Reserve IAM users for break-glass only.',
      });
    }

    // Resource missing tags block (compliance / cost allocation)
    const TAG_REQUIRED = /^aws_(instance|db_instance|rds_cluster|s3_bucket|lb|elb|ebs_volume|efs_file_system|elasticache_cluster)$/;
    if (TAG_REQUIRED.test(res.type) && !res.attrs.has('tags')) {
      issues += this._flag(result, `terraform:no-tags:${res.type}:${rel}:${res.startLine}`, {
        severity: 'warning',
        file: rel,
        line: res.startLine,
        resource: `${res.type}.${res.name}`,
        message: `${res.type} has no \`tags\` block — breaks cost allocation, incident ownership, and compliance inventory`,
        suggestion: 'Add a `tags = { Environment = "...", Owner = "...", CostCenter = "..." }` block. Ideally enforce via `default_tags` on the provider.',
      });
    }

    for (const h of scanMultiCloud(res, env, ctx)) {
      issues += this._flag(result, `terraform:${h.id}:${rel}:${h.line}`, {
        severity: h.advisory ? 'info' : 'warning',
        file: rel,
        line: h.line,
        resource: `${res.type}.${res.name}`,
        message: h.message,
        suggestion: h.suggestion,
      });
    }

    // local_file with overly permissive mode
    if (res.type === 'local_file') {
      const perm = getAttrValue(res, 'file_permission', env);
      if (typeof perm.value === 'string' && /^0?(777|666|7[0-7][7])$/.test(perm.value)) {
        issues += this._flag(result, `terraform:loose-file-perms:${rel}:${res.startLine}`, {
          severity: 'info',
          file: rel,
          line: perm.line,
          resource: `${res.type}.${res.name}`,
          message: `local_file writes with \`file_permission = "${perm.value}"\` — world-writable / world-readable`,
          suggestion: 'Set `file_permission = "0600"` (or "0640" if a group needs read). Leave 0644 only for truly public artifacts.',
        });
      }
    }

    return issues;
  }

  _scanSecurityGroupIngress(res, env, rel, result) {
    let issues = 0;
    const ruleNodes = [];
    if (res.type === 'aws_security_group') {
      for (const b of res.blocks) {
        if (b.kind === 'ingress') ruleNodes.push(b);
      }
    } else if (res.type === 'aws_security_group_rule') {
      const ruleType = getAttrValue(res, 'type', env);
      if (ruleType.found && String(ruleType.value).toLowerCase() === 'egress') return 0;
      ruleNodes.push(res);
    } else if (res.type === 'aws_vpc_security_group_ingress_rule') {
      ruleNodes.push(res);
    }

    for (const node of ruleNodes) {
      const cidrV4 = getAttrValue(node, 'cidr_blocks', env).value ?? getAttrValue(node, 'cidr_ipv4', env).value;
      const cidrV6 = getAttrValue(node, 'ipv6_cidr_blocks', env).value ?? getAttrValue(node, 'cidr_ipv6', env).value;
      const worldOpen = isWorldCidr(cidrV4) || isWorldCidr(cidrV6);
      if (!worldOpen) continue;

      const protoVal = getAttrValue(node, 'protocol', env).value ?? getAttrValue(node, 'ip_protocol', env).value;
      const isAllTraffic = String(protoVal) === '-1' || String(protoVal).toLowerCase() === 'all';
      if (isAllTraffic) {
        issues += this._flag(result, `terraform:open-port:all-ports:${rel}:${node.startLine}`, {
          severity: 'error',
          file: rel,
          line: node.startLine,
          resource: `${res.type}.${res.name}`,
          message: 'All inbound traffic (protocol -1) open to 0.0.0.0/0 or ::/0 — exposes every port on the instance to the internet',
          suggestion: 'Restrict protocol, ports, and CIDR to a bastion/VPN range or private subnet.',
        });
        continue;
      }

      const fromVal = getAttrValue(node, 'from_port', env).value;
      const toVal = getAttrValue(node, 'to_port', env).value;
      const from = typeof fromVal === 'number' ? fromVal : null;
      const to = typeof toVal === 'number' ? toVal : null;
      if (from === null || to === null) continue;

      for (const [port, { id, label }] of DANGER_PORTS) {
        if (from <= port && port <= to) {
          issues += this._flag(result, `terraform:open-port:${id}:${rel}:${res.startLine}`, {
            severity: 'error',
            file: rel,
            line: node.startLine,
            resource: `${res.type}.${res.name}`,
            message: `${label} (port ${port}) open to 0.0.0.0/0 or ::/0 — anyone on the internet can attempt to connect`,
            suggestion: 'Restrict the CIDR to a bastion/VPN CIDR, or put the service behind a private-subnet load balancer.',
          });
          break;
        }
      }
    }
    return issues;
  }

  /**
   * AWS roles / policy documents that trust GitHub's OIDC provider for any
   * repository. A `.tf.json` file is judged as one block; HCL per role resource
   * and per aws_iam_policy_document data source.
   */
  _scanOidcTrust(content, ast, rel, result) {
    const providerRefs = ast.resources
      .filter((r) => r.type === 'aws_iam_openid_connect_provider' && r.docBody.includes(GH_OIDC))
      .map((r) => `aws_iam_openid_connect_provider.${r.name}`);
    const blocks = /\.tf\.json$/.test(rel)
      ? [{ type: 'aws_iam_role', name: '(json)', startLine: 1, docBody: content }]
      : [
        ...ast.resources.filter((r) => r.type === 'aws_iam_role'),
        ...ast.dataBlocks.filter((d) => d.type === 'aws_iam_policy_document'),
      ];
    let issues = 0;
    for (const b of blocks) {
      for (const f of oidcTrustIssues(b.docBody, providerRefs)) {
        const wild = f.kind === 'wildcard-sub';
        issues += this._flag(result, `terraform:oidc-trust-any-repo:${rel}:${b.startLine}`, {
          severity: 'error',
          file: rel,
          line: b.startLine,
          resource: `${b.type}.${b.name}`,
          message: wild
            ? `GitHub OIDC trust \`:sub\` is \`${f.value}\` — any repository (or any owner's repository) can assume this role`
            : 'GitHub OIDC trust has no `:sub` condition (an `aud` check alone) — any GitHub Actions workflow in any repository can assume this role',
          suggestion: 'Pin `token.actions.githubusercontent.com:sub` under `StringEquals` to `repo:<owner>/<repo>:ref:refs/heads/<branch>` (or `:environment:<name>`).',
        });
      }
    }
    return issues;
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = TerraformModule;
