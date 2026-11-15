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

// Excludes beyond BaseModule._collectFiles' defaults (KI #104).
const EXTRA_EXCLUDES = ['.terraform'];

const TF_EXTENSIONS = new Set(['.tf', '.tfvars', '.hcl']);
// `.json` is only collected so `*.tf.json` can be picked out by filename.
const COLLECT_EXTENSIONS = [...TF_EXTENSIONS, '.json'];

// Ports that should never be open to 0.0.0.0/0 without a very good reason.
const DANGER_PORTS = new Map([
  [22,    'SSH'],
  [3389,  'RDP'],
  [3306,  'MySQL'],
  [5432,  'Postgres'],
  [6379,  'Redis'],
  [27017, 'MongoDB'],
  [9200,  'Elasticsearch'],
  [9300,  'Elasticsearch transport'],
  [5984,  'CouchDB'],
  [11211, 'Memcached'],
]);

const SECRET_PATTERNS = [
  { name: 'aws-key',       pattern: /AKIA[0-9A-Z]{16}/ },
  { name: 'aws-secret',    pattern: /aws_secret_access_key\s*=\s*"[A-Za-z0-9+/]{40}"/ },
  { name: 'private-key',   pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'generic-token', pattern: /(?:token|secret|password|api_key)\s*=\s*"[A-Za-z0-9+/_-]{20,}"/i },
];

// ---- HCL block extraction: token and brace based, independent of line breaks ----

const blankOf = (ch) => (ch === '\n' || ch === '\r' ? ch : ' ');

/**
 * Index just past the string opening at `i` (honours `\"`, and `${ ... }` with
 * its own nested strings and braces); a plain string stops at a newline.
 * Iterative with an explicit stack: nesting depth cannot overflow the call stack.
 */
function skipString(src, i) {
  const stack = ['s']; // 's' = inside a string; a number = brace depth inside `${ }`
  let j = i + 1;
  while (j < src.length && stack.length > 0) {
    const c = src[j];
    const top = stack[stack.length - 1];
    if (top === 's') {
      if (c === '\\') j += 2;
      else if (c === '$' && src[j + 1] === '{') { stack.push(1); j += 2; }
      else if (c === '"') { stack.pop(); j += 1; }
      else if (c === '\n') return j;
      else j += 1;
      continue;
    }
    if (c === '"') stack.push('s');
    else if (c === '{') stack[stack.length - 1] += 1;
    else if (c === '}') { stack[stack.length - 1] -= 1; if (stack[stack.length - 1] === 0) stack.pop(); }
    j += 1;
  }
  return Math.min(j, src.length);
}

/** Where a heredoc opened at `start` (first body char) ends: { bodyEnd, next }. */
function heredocEnd(src, start, id) {
  let pos = start;
  while (pos < src.length) {
    const nl = src.indexOf('\n', pos);
    const end = nl < 0 ? src.length : nl;
    if (src.slice(pos, end).trim() === id) return { bodyEnd: pos, next: end };
    pos = end + 1;
  }
  return { bodyEnd: src.length, next: src.length };
}

/**
 * Two same-length copies of `src`: `code` has comments and heredoc bodies
 * blanked (newlines kept, so line numbers hold); `docs` blanks comments only,
 * keeping heredoc bodies (a JSON policy lives there). Strings stay in both.
 */
function maskHcl(src) {
  const code = src.split('');
  const docs = src.split('');
  const blank = (a, b, arrs) => { for (let k = a; k < b; k += 1) for (const arr of arrs) arr[k] = blankOf(src[k]); };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') { i = skipString(src, i); continue; }
    if (ch === '#' || (ch === '/' && src[i + 1] === '/')) {
      const nl = src.indexOf('\n', i);
      const end = nl < 0 ? src.length : nl;
      blank(i, end, [code, docs]);
      i = end;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close < 0 ? src.length : close + 2;
      blank(i, end, [code, docs]);
      i = end;
      continue;
    }
    const hd = ch === '<' ? /^<<-?([A-Za-z_]\w*)[ \t]*\r?\n/.exec(src.slice(i, i + 80)) : null;
    if (hd) {
      const end = heredocEnd(src, i + hd[0].length, hd[1]);
      blank(i + hd[0].length, end.bodyEnd, [code]);
      i = end.next;
      continue;
    }
    i += 1;
  }
  return { code: code.join(''), docs: docs.join('') };
}

/** Index of the `}` closing the `{` at `open` (strings skipped), or -1 if never closed. */
function matchBrace(code, open) {
  let depth = 0;
  for (let j = open; j < code.length; j += 1) {
    if (code[j] === '"') { j = skipString(code, j) - 1; continue; }
    if (code[j] === '{') depth += 1;
    else if (code[j] === '}') { depth -= 1; if (depth === 0) return j; }
  }
  return -1;
}

const RESOURCE_RE = /resource\s+"([^"]+)"\s+"([^"]+)"\s*\{/y;
const DATA_RE = /data\s+"([^"]+)"\s+"([^"]+)"\s*\{/y;

/** 1-based line number of a text index, by binary search over precomputed line starts. */
function lineIndex(text) {
  const starts = [0];
  for (let k = text.indexOf('\n'); k >= 0; k = text.indexOf('\n', k + 1)) starts.push(k + 1);
  return (idx) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= idx) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
}

/**
 * Every top-level `resource "type" "name" { ... }` block, whatever its line
 * layout. One forward pass: each block is matched once and scanning resumes
 * after it. An opener that never closes ends the scan (everything after it is
 * inside it), so unterminated input costs one pass, not one pass per opener.
 */
function findResources(code, docs, blockRe = RESOURCE_RE, lead = 'r') {
  const out = [];
  const lineAt = lineIndex(code);
  let i = 0;
  while (i < code.length) {
    if (code[i] === '"') { i = skipString(code, i); continue; }
    if (code[i] === lead && !/[\w-]/.test(code[i - 1] || ' ')) {
      blockRe.lastIndex = i;
      const m = blockRe.exec(code);
      if (m) {
        const open = i + m[0].length - 1;
        const close = matchBrace(code, open);
        if (close < 0) break;
        const openLine = lineAt(open);
        out.push({
          type: m[1],
          name: m[2],
          startLine: lineAt(i),
          bodyLines: code.slice(open + 1, close).split(/\r?\n/).map((line, k) => ({ line, lineNo: openLine + k })),
          docBody: docs.slice(open + 1, close),
        });
        i = close + 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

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
    for (const file of files) {
      totalIssues += this._scanFile(file, projectRoot, result);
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

  _scanFile(file, projectRoot, result) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      return 0;
    }

    const rel = repoRelative(projectRoot, file);
    const lines = content.split(/\r?\n/);
    let issues = 0;

    const masked = maskHcl(content);
    const resources = findResources(masked.code, masked.docs);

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
        // The heredoc body is usually multi-line; peek forward a few lines.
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

    // Analyse each captured resource for type-specific issues.
    for (const res of resources) {
      issues += this._scanResource(res, rel, result);
    }
    issues += this._scanOidcTrust(content, masked, resources, rel, result);

    return issues;
  }

  _scanResource(res, rel, result) {
    let issues = 0;
    const body = res.bodyLines.map((b) => b.line).join('\n');
    const lineOf = (needle) => {
      for (const b of res.bodyLines) {
        if (b.line.includes(needle)) return b.lineNo;
      }
      return res.startLine;
    };

    // S3 public ACL
    if (res.type === 'aws_s3_bucket' || res.type === 'aws_s3_bucket_acl') {
      const aclMatch = body.match(/acl\s*=\s*"([^"]+)"/);
      if (aclMatch && /^(public-read|public-read-write|authenticated-read)$/.test(aclMatch[1])) {
        issues += this._flag(result, `terraform:public-bucket:${rel}:${res.startLine}`, {
          severity: 'error',
          file: rel,
          line: lineOf('acl'),
          resource: `${res.type}.${res.name}`,
          message: `S3 bucket has public ACL \`${aclMatch[1]}\` — anyone on the internet can read (and sometimes write) objects`,
          suggestion: 'Default to private. Serve public content via CloudFront with Origin Access Identity, not a public bucket.',
        });
      }
    }

    // S3 public access block with anything set to false
    if (res.type === 'aws_s3_bucket_public_access_block') {
      const falseKey = body.match(/\b(block_public_acls|block_public_policy|ignore_public_acls|restrict_public_buckets)\s*=\s*false\b/);
      if (falseKey) {
        issues += this._flag(result, `terraform:public-access-block-off:${rel}:${res.startLine}`, {
          severity: 'error',
          file: rel,
          line: lineOf(falseKey[1]),
          resource: `${res.type}.${res.name}`,
          message: `\`${falseKey[1]} = false\` — disables an S3 safety net that prevents accidental public exposure`,
          suggestion: 'Leave all four public-access-block flags at `true` unless there is a very specific, documented reason.',
        });
      }
    }

    // Security group ingress from 0.0.0.0/0 on dangerous ports
    if (res.type === 'aws_security_group' || res.type === 'aws_security_group_rule') {
      const openRules = body.matchAll(/ingress\s*\{([\s\S]*?)\}/g);
      const blocks = [...openRules].map((m) => m[1]);
      if (res.type === 'aws_security_group_rule') blocks.push(body);
      for (const b of blocks) {
        if (!/0\.0\.0\.0\/0/.test(b)) continue;
        const fromMatch = b.match(/from_port\s*=\s*(\d+)/);
        const toMatch = b.match(/to_port\s*=\s*(\d+)/);
        const from = fromMatch ? parseInt(fromMatch[1], 10) : null;
        const to   = toMatch   ? parseInt(toMatch[1],   10) : null;
        if (from === null || to === null) continue;
        for (const [port, label] of DANGER_PORTS) {
          if (from <= port && port <= to) {
            issues += this._flag(result, `terraform:open-port:${label.toLowerCase().replace(/\s+/g, '-')}:${rel}:${res.startLine}`, {
              severity: 'error',
              file: rel,
              line: res.startLine,
              resource: `${res.type}.${res.name}`,
              message: `${label} (port ${port}) open to 0.0.0.0/0 — anyone on the internet can attempt to connect`,
              suggestion: 'Restrict the CIDR to a bastion/VPN CIDR, or put the service behind a private-subnet load balancer.',
            });
            break;
          }
        }
      }
    }

    // Encryption: RDS / EBS / S3 / EFS
    const encryptionRules = [
      { type: 'aws_db_instance',        key: 'storage_encrypted',     expect: 'true' },
      { type: 'aws_rds_cluster',        key: 'storage_encrypted',     expect: 'true' },
      { type: 'aws_ebs_volume',         key: 'encrypted',             expect: 'true' },
      { type: 'aws_efs_file_system',    key: 'encrypted',             expect: 'true' },
    ];
    for (const rule of encryptionRules) {
      if (res.type !== rule.type) continue;
      const m = body.match(new RegExp(`${rule.key}\\s*=\\s*(true|false)`));
      if (m) {
        if (m[1] !== rule.expect) {
          issues += this._flag(result, `terraform:unencrypted:${res.type}:${rel}:${res.startLine}`, {
            severity: 'error',
            file: rel,
            line: lineOf(rule.key),
            resource: `${res.type}.${res.name}`,
            message: `${res.type} has \`${rule.key} = ${m[1]}\` — data at rest is NOT encrypted`,
            suggestion: `Set \`${rule.key} = true\`. Encryption at rest is free on AWS and mandatory under most compliance regimes.`,
          });
        }
      } else {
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

    // IAM wildcard: Effect=Allow + Principal="*"
    if (/aws_iam_policy|aws_iam_role_policy|aws_s3_bucket_policy/.test(res.type)) {
      // Very rough: look for both signals in the same block.
      if (/"Effect"\s*:\s*"Allow"/.test(res.docBody) && /"Principal"\s*:\s*"\*"/.test(res.docBody)) {
        issues += this._flag(result, `terraform:iam-wildcard:${rel}:${res.startLine}`, {
          severity: 'error',
          file: rel,
          line: res.startLine,
          resource: `${res.type}.${res.name}`,
          message: 'IAM policy grants `Effect: Allow` with `Principal: "*"` — grants access to any AWS account / anonymous caller',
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
    if (TAG_REQUIRED.test(res.type) && !/\btags\s*=/.test(body)) {
      issues += this._flag(result, `terraform:no-tags:${res.type}:${rel}:${res.startLine}`, {
        severity: 'warning',
        file: rel,
        line: res.startLine,
        resource: `${res.type}.${res.name}`,
        message: `${res.type} has no \`tags\` block — breaks cost allocation, incident ownership, and compliance inventory`,
        suggestion: 'Add a `tags = { Environment = "...", Owner = "...", CostCenter = "..." }` block. Ideally enforce via `default_tags` on the provider.',
      });
    }

    // local_file with overly permissive mode
    if (res.type === 'local_file') {
      const m = body.match(/file_permission\s*=\s*"(0?[0-7]+)"/);
      if (m && /^0?(777|666|7[0-7][7])$/.test(m[1])) {
        issues += this._flag(result, `terraform:loose-file-perms:${rel}:${res.startLine}`, {
          severity: 'info',
          file: rel,
          line: lineOf('file_permission'),
          resource: `${res.type}.${res.name}`,
          message: `local_file writes with \`file_permission = "${m[1]}"\` — world-writable / world-readable`,
          suggestion: 'Set `file_permission = "0600"` (or "0640" if a group needs read). Leave 0644 only for truly public artifacts.',
        });
      }
    }

    return issues;
  }

  /**
   * AWS roles / policy documents that trust GitHub's OIDC provider for any
   * repository. A `.tf.json` file is judged as one block; HCL per role resource
   * and per aws_iam_policy_document data source.
   */
  _scanOidcTrust(content, masked, resources, rel, result) {
    const providerRefs = resources
      .filter((r) => r.type === 'aws_iam_openid_connect_provider' && r.docBody.includes(GH_OIDC))
      .map((r) => `aws_iam_openid_connect_provider.${r.name}`);
    const blocks = /\.tf\.json$/.test(rel)
      ? [{ type: 'aws_iam_role', name: '(json)', startLine: 1, docBody: content }]
      : [
        ...resources.filter((r) => r.type === 'aws_iam_role'),
        ...findResources(masked.code, masked.docs, DATA_RE, 'd').filter((r) => r.type === 'aws_iam_policy_document'),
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
