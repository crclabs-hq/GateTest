'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { assertGrowsLinearly } = require('./helpers/growth-guard');

const {
  parseHclBlocks,
  scanTerraformSource,
  scanTerraformDirectory,
  TERRAFORM_PROVER_RULES,
} = require('../src/core/terraform-iac-prover');

describe('Terraform / HCL Parser (parseHclBlocks)', () => {
  it('strips comments, tracks heredocs, nested blocks, attributes, and exact 1-based lines', () => {
    const tf = [
      '# Leading hash comment',
      '// Leading slash comment',
      '/* Block comment',
      '   spanning two lines */',
      'resource "aws_iam_policy" "example" {',
      '  name   = "reader" # trailing comment',
      '  policy = <<-EOF',
      '    {"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:GetObject"],"Resource":"arn:aws:s3:::bucket/*"}]}',
      '  EOF',
      '}',
      'module "net" {',
      '  source = "./modules/net"',
      '}',
      'variable "env" {',
      '  default = "prod"',
      '}',
      'data "aws_iam_policy_document" "doc" {',
      '  statement {',
      '    effect    = "Allow"',
      '    actions   = ["s3:GetObject"]',
      '    resources = ["arn:aws:s3:::bucket/*"]',
      '  }',
      '}',
    ].join('\n');

    const blocks = parseHclBlocks(tf);
    assert.equal(blocks.length, 4);
    assert.equal(blocks[0].type, 'resource');
    assert.deepEqual(blocks[0].labels, ['aws_iam_policy', 'example']);
    assert.equal(blocks[0].line, 5);
    assert.equal(blocks[0].attributes.name.value, 'reader');
    assert.equal(blocks[0].attributes.name.line, 6);
    assert.equal(blocks[0].attributes.policy.kind, 'heredoc');
    assert.equal(blocks[0].attributes.policy.line, 7);
    assert.equal(blocks[1].type, 'module');
    assert.equal(blocks[2].type, 'variable');
    assert.equal(blocks[3].type, 'data');
    assert.equal(blocks[3].blocks.length, 1);
    assert.equal(blocks[3].blocks[0].type, 'statement');
    assert.equal(blocks[3].blocks[0].line, 18);
  });

  it('exports all 6 core rule definitions with CWE metadata and never hardcodes unproven BLOCKED standing', () => {
    assert.equal(TERRAFORM_PROVER_RULES.length, 6);
    for (const rule of TERRAFORM_PROVER_RULES) {
      assert.equal(rule.defaultSeverity, 'error');
      assert.equal(rule.verdict, undefined);
      assert.match(rule.cwe, /^CWE-\d+$/);
    }
  });
});

const PROVEN_TF_LEDGER = {
  rules: [
    ...TERRAFORM_PROVER_RULES.map((r) => ({ ruleId: r.id, tp: 200, fp: 0, controlPairs: 1 })),
    { ruleId: 'terraform:azure-storage-public-blob', tp: 200, fp: 0, controlPairs: 1 },
    { ruleId: 'terraform:gcp-storage-public-iam', tp: 200, fp: 0, controlPairs: 1 },
    { ruleId: 'terraform:alicloud-oss-public-acl', tp: 200, fp: 0, controlPairs: 1 },
    { ruleId: 'terraform:aws-neptune-unencrypted', tp: 200, fp: 0, controlPairs: 1 },
  ],
};

describe('Terraform IaC Security Prover — Control Pairs (6 Rules)', () => {
  it('Rule 1 (tf-public-storage-exposure): positive controls -> BLOCKED; negative controls -> PASSED', () => {
    const badTf = `
      resource "aws_s3_bucket_public_access_block" "bad_block" {
        bucket                  = aws_s3_bucket.data.id
        block_public_acls       = false
        block_public_policy     = true
        restrict_public_buckets = false
      }
      resource "aws_s3_bucket" "public_acl" {
        bucket = "exports-bucket"
        acl    = "public-read"
      }
      resource "azurerm_storage_account" "public_az" {
        name                            = "corpstorageacct"
        allow_nested_items_to_be_public = true
      }
    `;
    const badRes = scanTerraformSource(badTf, 'storage-bad.tf');
    // terraform:azure-storage-public-blob earned proven standing in P2.1d Wave 4 (158/158 across 74 repos) -> BLOCKED;
    // unproven tf-public-storage-exposure findings remain ADVISORY until proven.
    assert.equal(badRes.verdict, 'BLOCKED');
    assert.equal(badRes.summary.blocked, 1);
    const unprovenRes = scanTerraformSource(badTf, 'storage-bad.tf', { ledger: { rules: [] } });
    assert.equal(unprovenRes.verdict, 'ADVISORY');
    assert.equal(unprovenRes.summary.blocked, 0);
    assert.equal(badRes.findings.length, 3);
    assert.ok(badRes.findings.every((f) => f.cwe === 'CWE-284'));
    assert.equal(badRes.findings.filter((f) => f.ruleId === 'tf-public-storage-exposure').length, 2);
    assert.equal(badRes.findings.filter((f) => f.ruleId === 'terraform:azure-storage-public-blob' && f.provider === 'azure').length, 1);
    const provenRes = scanTerraformSource(badTf, 'storage-bad.tf', { ledger: PROVEN_TF_LEDGER });
    assert.equal(provenRes.verdict, 'BLOCKED');
    assert.equal(provenRes.summary.blocked, 3);

    const goodTf = `
      resource "aws_s3_bucket_public_access_block" "good_block" {
        bucket                  = aws_s3_bucket.data.id
        block_public_acls       = true
        block_public_policy     = true
        ignore_public_acls      = true
        restrict_public_buckets = true
      }
      resource "aws_s3_bucket" "private_bucket" {
        bucket = "private-exports"
        acl    = "private"
      }
      resource "azurerm_storage_account" "private_az" {
        name                            = "corpstorageacct"
        allow_nested_items_to_be_public = false
      }
    `;
    const goodRes = scanTerraformSource(goodTf, 'storage-good.tf');
    assert.equal(goodRes.verdict, 'PASSED');
    assert.equal(goodRes.findings.length, 0);
  });

  it('Rule 2 (tf-open-security-group): positive controls -> BLOCKED; negative controls -> PASSED', () => {
    const badTf = `
      resource "aws_security_group" "ssh_open" {
        name = "ssh-open"
        ingress {
          from_port   = 22
          to_port     = 22
          protocol    = "tcp"
          cidr_blocks = ["0.0.0.0/0"]
        }
      }
      resource "aws_security_group_rule" "wide_ipv6" {
        type             = "ingress"
        from_port        = 0
        to_port          = 65535
        protocol         = "tcp"
        ipv6_cidr_blocks = ["::/0"]
      }
      resource "aws_security_group_rule" "pg_open" {
        type        = "ingress"
        from_port   = 5432
        to_port     = 5432
        protocol    = "tcp"
        cidr_blocks = ["0.0.0.0/0"]
      }
    `;
    const badRes = scanTerraformSource(badTf, 'sg-bad.tf');
    assert.equal(badRes.verdict, 'ADVISORY');
    assert.equal(badRes.summary.blocked, 0);
    assert.equal(badRes.findings.length, 3);
    assert.ok(badRes.findings.every((f) => f.ruleId === 'tf-open-security-group' && f.cwe === 'CWE-284'));
    assert.equal(scanTerraformSource(badTf, 'sg-bad.tf', { ledger: PROVEN_TF_LEDGER }).verdict, 'BLOCKED');

    const goodTf = `
      resource "aws_security_group" "https_and_corp_ssh" {
        name = "web-and-bastion"
        ingress {
          from_port   = 443
          to_port     = 443
          protocol    = "tcp"
          cidr_blocks = ["0.0.0.0/0"]
        }
        ingress {
          from_port   = 22
          to_port     = 22
          protocol    = "tcp"
          cidr_blocks = ["10.0.0.0/8"]
        }
        egress {
          from_port   = 0
          to_port     = 65535
          protocol    = "tcp"
          cidr_blocks = ["0.0.0.0/0"]
        }
      }
    `;
    const goodRes = scanTerraformSource(goodTf, 'sg-good.tf');
    assert.equal(goodRes.verdict, 'PASSED');
    assert.equal(goodRes.findings.length, 0);
  });

  it('Rule 3 (tf-iam-wildcard-admin): positive controls -> BLOCKED; negative controls -> PASSED', () => {
    const badTf = `
      data "aws_iam_policy_document" "admin_doc" {
        statement {
          effect    = "Allow"
          actions   = ["*"]
          resources = ["*"]
        }
      }
      resource "aws_iam_policy" "heredoc_admin" {
        name   = "heredoc-admin"
        policy = <<-EOF
          {
            "Version": "2012-10-17",
            "Statement": [
              { "Effect": "Allow", "Action": "*", "Resource": "*" }
            ]
          }
        EOF
      }
      resource "aws_iam_role_policy" "jsonencode_admin" {
        name = "jsonencode-admin"
        policy = jsonencode({
          Version = "2012-10-17"
          Statement = [{
            Effect   = "Allow"
            Action   = ["*"]
            Resource = ["*"]
          }]
        })
      }
    `;
    const badRes = scanTerraformSource(badTf, 'iam-bad.tf');
    assert.equal(badRes.verdict, 'ADVISORY');
    assert.equal(badRes.summary.blocked, 0);
    assert.equal(badRes.findings.length, 3);
    assert.ok(badRes.findings.every((f) => f.ruleId === 'tf-iam-wildcard-admin' && f.cwe === 'CWE-269'));
    assert.equal(scanTerraformSource(badTf, 'iam-bad.tf', { ledger: PROVEN_TF_LEDGER }).verdict, 'BLOCKED');

    const goodTf = `
      data "aws_iam_policy_document" "scoped_and_deny" {
        statement {
          effect    = "Allow"
          actions   = ["s3:GetObject"]
          resources = ["arn:aws:s3:::corp-bucket/*"]
        }
        statement {
          effect    = "Deny"
          actions   = ["*"]
          resources = ["*"]
        }
      }
      resource "aws_iam_policy" "scoped_json" {
        name = "scoped-reader"
        policy = jsonencode({
          Version = "2012-10-17"
          Statement = [{
            Effect   = "Allow"
            Action   = ["s3:GetObject"]
            Resource = "arn:aws:s3:::corp-bucket/*"
          }]
        })
      }
    `;
    const goodRes = scanTerraformSource(goodTf, 'iam-good.tf');
    assert.equal(goodRes.verdict, 'PASSED');
    assert.equal(goodRes.findings.length, 0);
  });

  it('Rule 4 (tf-unencrypted-storage-or-public-db): positive controls -> BLOCKED; negative controls -> PASSED', () => {
    const badTf = `
      resource "aws_db_instance" "unenc_public_db" {
        engine              = "postgres"
        storage_encrypted   = false
        publicly_accessible = true
      }
      resource "aws_rds_cluster" "unenc_cluster" {
        cluster_identifier = "prod"
        storage_encrypted  = false
      }
      resource "aws_ebs_volume" "unenc_vol" {
        availability_zone = "us-east-1a"
        encrypted         = false
      }
    `;
    const badRes = scanTerraformSource(badTf, 'db-bad.tf');
    assert.equal(badRes.verdict, 'ADVISORY');
    assert.equal(badRes.summary.blocked, 0);
    assert.equal(badRes.findings.length, 4);
    assert.ok(badRes.findings.every((f) => f.ruleId === 'tf-unencrypted-storage-or-public-db' && f.cwe === 'CWE-311'));
    assert.equal(scanTerraformSource(badTf, 'db-bad.tf', { ledger: PROVEN_TF_LEDGER }).verdict, 'BLOCKED');

    const goodTf = `
      resource "aws_db_instance" "hardened_db" {
        engine              = "postgres"
        storage_encrypted   = true
        publicly_accessible = false
      }
      resource "aws_ebs_volume" "enc_vol" {
        availability_zone = "us-east-1a"
        encrypted         = true
      }
    `;
    const goodRes = scanTerraformSource(goodTf, 'db-good.tf');
    assert.equal(goodRes.verdict, 'PASSED');
    assert.equal(goodRes.findings.length, 0);
  });

  it('Rule 5 (tf-hardcoded-secret): positive controls -> BLOCKED; negative controls -> PASSED', () => {
    const badTf = `
      resource "aws_db_instance" "hardcoded_pw" {
        engine            = "postgres"
        password          = "SuperSecretProdPass99!"
        storage_encrypted = true
      }
      variable "api_key" {
        type    = string
        default = "live-static-credential-value"
      }
    `;
    const badRes = scanTerraformSource(badTf, 'secrets-bad.tf');
    assert.equal(badRes.verdict, 'ADVISORY');
    assert.equal(badRes.summary.blocked, 0);
    assert.equal(badRes.findings.length, 2);
    assert.ok(badRes.findings.every((f) => f.ruleId === 'tf-hardcoded-secret' && f.cwe === 'CWE-798'));
    assert.equal(scanTerraformSource(badTf, 'secrets-bad.tf', { ledger: PROVEN_TF_LEDGER }).verdict, 'BLOCKED');

    const goodTf = `
      resource "aws_db_instance" "dynamic_pw" {
        engine            = "postgres"
        password          = random_password.db.result
        master_password   = data.aws_secretsmanager_secret_version.db.secret_string
        storage_encrypted = true
      }
      resource "example_client" "var_refs" {
        api_key     = var.api_key
        secret_key  = "\${var.secret_key}"
        private_key = ""
      }
      variable "db_password" {
        type      = string
        sensitive = true
        default   = ""
      }
    `;
    const goodRes = scanTerraformSource(goodTf, 'secrets-good.tf');
    assert.equal(goodRes.verdict, 'PASSED');
    assert.equal(goodRes.findings.length, 0);
  });

  it('Rule 6 (tf-imds-v1-allowed): positive control -> BLOCKED; negative control -> PASSED', () => {
    const badTf = `
      resource "aws_instance" "web" {
        ami           = "ami-0123456789abcdef0"
        instance_type = "t3.micro"
        metadata_options {
          http_endpoint = "enabled"
          http_tokens   = "optional"
        }
      }
      resource "aws_launch_template" "tpl" {
        name_prefix = "app-"
        metadata_options {
          http_tokens = "optional"
        }
      }
    `;
    const badRes = scanTerraformSource(badTf, 'imds-bad.tf');
    assert.equal(badRes.verdict, 'ADVISORY');
    assert.equal(badRes.summary.blocked, 0);
    assert.equal(badRes.findings.length, 2);
    assert.ok(badRes.findings.every((f) => f.ruleId === 'tf-imds-v1-allowed' && f.cwe === 'CWE-918'));
    assert.equal(scanTerraformSource(badTf, 'imds-bad.tf', { ledger: PROVEN_TF_LEDGER }).verdict, 'BLOCKED');

    const goodTf = `
      resource "aws_instance" "web_v2" {
        ami           = "ami-0123456789abcdef0"
        instance_type = "t3.micro"
        metadata_options {
          http_endpoint = "enabled"
          http_tokens   = "required"
        }
      }
    `;
    const goodRes = scanTerraformSource(goodTf, 'imds-good.tf');
    assert.equal(goodRes.verdict, 'PASSED');
    assert.equal(goodRes.findings.length, 0);
  });

  it('Unified multi-cloud rules (Azure, GCP, Alicloud, Neptune) fire through scanTerraformSource and respect standing', () => {
    const multiBad = `
      resource "google_storage_bucket_iam_binding" "pub" {
        bucket  = "pub-bkt"
        role    = "roles/storage.objectViewer"
        members = ["allUsers"]
      }
      resource "azurerm_key_vault" "kv" {
        sku_name = "standard"
      }
      resource "alicloud_oss_bucket" "oss" {
        acl = "public-read"
      }
      resource "aws_neptune_cluster" "graph" {
        storage_encrypted                   = false
        iam_database_authentication_enabled = true
      }
    `;
    const adv = scanTerraformSource(multiBad, 'multicloud.tf', { ledger: { rules: [] } });
    assert.equal(adv.verdict, 'ADVISORY');
    assert.equal(adv.summary.blocked, 0);
    const live = scanTerraformSource(multiBad, 'multicloud.tf');
    assert.equal(live.verdict, 'BLOCKED');
    assert.equal(live.summary.blocked, 1);
    const ids = new Set(adv.findings.map((f) => f.ruleId));
    assert.ok(ids.has('terraform:gcp-storage-public-iam'));
    assert.ok(ids.has('terraform:azure-keyvault-no-purge-protection'));
    assert.ok(ids.has('terraform:alicloud-oss-public-acl'));
    assert.ok(ids.has('terraform:aws-neptune-unencrypted'));
    const proven = scanTerraformSource(multiBad, 'multicloud.tf', { ledger: PROVEN_TF_LEDGER });
    assert.equal(proven.verdict, 'BLOCKED');
    assert.equal(proven.summary.blocked, 3);
  });
});

describe('Directory Scanner Security, Excludes & 1 MB Stress Performance', () => {
  it('refuses symlink escapes, skips WALK_EXCLUDES (.terraform), and reports NOT CHECKED on empty dir', (t) => {
    const outsideDir = makeTempDir('gt-tf-outside-');
    const rootDir = makeTempDir('gt-tf-root-');
    const emptyDir = makeTempDir('gt-tf-empty-');
    t.after(() => {
      removeTempDir(outsideDir);
      removeTempDir(rootDir);
      removeTempDir(emptyDir);
    });

    const outsideSecretTf = path.join(outsideDir, 'escaped.tf');
    fs.writeFileSync(outsideSecretTf, 'resource "aws_ebs_volume" "x" { encrypted = false }\n');
    fs.symlinkSync(outsideSecretTf, path.join(rootDir, 'escape-file.tf'));
    fs.symlinkSync(outsideDir, path.join(rootDir, 'escape-dir'));

    fs.mkdirSync(path.join(rootDir, '.terraform'), { recursive: true });
    fs.writeFileSync(path.join(rootDir, '.terraform', 'ignored.tf'), 'resource "aws_ebs_volume" "y" { encrypted = false }\n');

    fs.writeFileSync(path.join(rootDir, 'main.tf'), 'resource "aws_ebs_volume" "clean" { encrypted = true }\n');

    const res = scanTerraformDirectory(rootDir);
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.filesScanned, 1);
    assert.equal(res.findings.length, 0);
    const reasons = new Map(res.skipped.map((s) => [s.file, s.reason]));
    assert.equal(reasons.get('escape-file.tf'), 'symlink-refused');
    assert.equal(reasons.get('escape-dir'), 'symlink-refused');

    const emptyRes = scanTerraformDirectory(emptyDir);
    assert.equal(emptyRes.verdict, 'NOT CHECKED');
    assert.equal(emptyRes.filesScanned, 0);
  });

  it('scans a 1 MB .tf file in linear CPU time and rejects super-linear regressions', async () => {
    const chunk = [
      '# generated terraform resource block for stress test',
      'resource "aws_ebs_volume" "vol_template" {',
      '  availability_zone = "us-east-1a"',
      '  size              = 40',
      '  encrypted         = true',
      '}',
      '',
    ].join('\n');
    const tail = '\nresource "aws_instance" "tail" { metadata_options { http_tokens = "optional" } }\n';
    const buildTf = (repeats) => chunk.repeat(repeats) + tail;

    const smallRepeats = Math.ceil((128 * 1024) / chunk.length);
    const largeRepeats = smallRepeats * 8;
    const bigTf = buildTf(largeRepeats);
    assert.ok(Buffer.byteLength(bigTf, 'utf8') >= 1024 * 1024);

    const res = scanTerraformSource(bigTf, 'stress-1mb.tf');
    assert.equal(res.verdict, 'ADVISORY');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].ruleId, 'tf-imds-v1-allowed');

    // Measure CPU-time scaling (8x input => ~8x CPU, limit 8^1.5 ~= 22.6x) instead of a wall-clock ceiling.
    await assertGrowsLinearly(assert, 'scanTerraformSource 1 MB .tf', (repeats) => {
      const tf = buildTf(repeats);
      return () => scanTerraformSource(tf, 'stress-1mb.tf');
    }, { sizes: [smallRepeats, largeRepeats], maxEscalation: 1 });

    // QUADRATIC CONTROL: prove assertGrowsLinearly rejects a super-linear regression on the same helper.
    const quadraticScan = (repeats) => {
      const lines = buildTf(repeats).split('\n');
      return () => {
        let acc = 0;
        for (let i = 0; i < lines.length; i += 1) {
          for (let j = i; j < lines.length; j += 1) acc = (acc + (lines[i].length ^ lines[j].length)) | 0;
        }
        return acc;
      };
    };
    await assert.rejects(
      assertGrowsLinearly(assert, 'scanTerraformSource quadratic control', quadraticScan, { sizes: [100, 800], maxEscalation: 1, runs: 3, samplingBudgetMs: 80, maxRounds: 8 }),
      /super-linear growth/,
    );
  });
});
