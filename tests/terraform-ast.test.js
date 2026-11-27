'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TerraformModule = require('../src/modules/terraform');

async function scan(root) {
  const checks = [];
  const result = {
    checks,
    addCheck(name, passed, details = {}) {
      checks.push({ name, passed, ...details });
    },
  };
  await new TerraformModule().run(result, { projectRoot: root });
  return result;
}

describe('AST Terraform / HCL Security Prover', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-tf-ast-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const put = (name, text) => fs.writeFileSync(path.join(tmp, name), text);

  it('IAM jsonencode(): catches Effect = "Allow" + Principal = "*" / { AWS = "*" } and avoids Deny+Allow FP', async () => {
    // Vulnerable: HCL jsonencode with Principal = "*"
    put('main.tf', [
      'resource "aws_s3_bucket_policy" "bad_direct" {',
      '  bucket = aws_s3_bucket.main.id',
      '  policy = jsonencode({',
      '    Version = "2012-10-17",',
      '    Statement = [{',
      '      Effect    = "Allow",',
      '      Principal = "*",',
      '      Action    = "s3:GetObject",',
      '      Resource  = "*"',
      '    }]',
      '  })',
      '}',
    ].join('\n'));
    const r1 = await scan(tmp);
    assert.ok(r1.checks.some((c) => c.name.startsWith('terraform:iam-wildcard:')));

    // Vulnerable: Principal = { AWS = "*" }
    put('main.tf', [
      'resource "aws_s3_bucket_policy" "bad_aws_obj" {',
      '  bucket = aws_s3_bucket.main.id',
      '  policy = jsonencode({',
      '    Version = "2012-10-17",',
      '    Statement = [{',
      '      Effect    = "Allow",',
      '      Principal = { AWS = "*" },',
      '      Action    = "s3:GetObject",',
      '      Resource  = "*"',
      '    }]',
      '  })',
      '}',
    ].join('\n'));
    const r2 = await scan(tmp);
    assert.ok(r2.checks.some((c) => c.name.startsWith('terraform:iam-wildcard:')));

    // Control: Deny-all-non-TLS with Principal "*" + Allow scoped to specific ARN must NOT false-positive
    put('main.tf', [
      'resource "aws_s3_bucket_policy" "safe_split" {',
      '  bucket = aws_s3_bucket.main.id',
      '  policy = jsonencode({',
      '    Version = "2012-10-17",',
      '    Statement = [',
      '      {',
      '        Effect    = "Deny",',
      '        Principal = "*",',
      '        Action    = "s3:*",',
      '        Resource  = "*"',
      '      },',
      '      {',
      '        Effect    = "Allow",',
      '        Principal = { AWS = "arn:aws:iam::123456789012:root" },',
      '        Action    = "s3:GetObject",',
      '        Resource  = "*"',
      '      }',
      '    ]',
      '  })',
      '}',
    ].join('\n'));
    const r3 = await scan(tmp);
    assert.strictEqual(r3.checks.find((c) => c.name.startsWith('terraform:iam-wildcard:')), undefined);
  });

  it('Security Groups: catches IPv6 ::/0, protocol = "-1" all-traffic, and modern aws_vpc_security_group_ingress_rule; skips egress', async () => {
    // Vulnerable: IPv6 ::/0 on SSH
    put('main.tf', [
      'resource "aws_security_group" "ipv6_ssh" {',
      '  ingress {',
      '    from_port        = 22',
      '    to_port          = 22',
      '    protocol         = "tcp"',
      '    ipv6_cidr_blocks = ["::/0"]',
      '  }',
      '}',
    ].join('\n'));
    assert.ok((await scan(tmp)).checks.some((c) => c.name.startsWith('terraform:open-port:ssh:')));

    // Vulnerable: protocol = "-1" all traffic from 0.0.0.0/0
    put('main.tf', [
      'resource "aws_security_group" "all_in" {',
      '  ingress {',
      '    from_port   = 0',
      '    to_port     = 0',
      '    protocol    = "-1"',
      '    cidr_blocks = ["0.0.0.0/0"]',
      '  }',
      '}',
    ].join('\n'));
    assert.ok((await scan(tmp)).checks.some((c) => c.name.startsWith('terraform:open-port:all-ports:')));

    // Vulnerable: AWS provider v5 aws_vpc_security_group_ingress_rule
    put('main.tf', [
      'resource "aws_vpc_security_group_ingress_rule" "pg_v5" {',
      '  security_group_id = aws_security_group.db.id',
      '  cidr_ipv4         = "0.0.0.0/0"',
      '  from_port         = 5432',
      '  to_port           = 5432',
      '  ip_protocol       = "tcp"',
      '}',
    ].join('\n'));
    assert.ok((await scan(tmp)).checks.some((c) => c.name.startsWith('terraform:open-port:postgres:')));

    // Control: egress rule to 0.0.0.0/0 on port 22 must NOT fire ingress open-port
    put('main.tf', [
      'resource "aws_security_group_rule" "outbound" {',
      '  type              = "egress"',
      '  from_port         = 22',
      '  to_port           = 22',
      '  protocol          = "tcp"',
      '  cidr_blocks       = ["0.0.0.0/0"]',
      '  security_group_id = aws_security_group.app.id',
      '}',
    ].join('\n'));
    assert.strictEqual((await scan(tmp)).checks.find((c) => c.name.startsWith('terraform:open-port:')), undefined);
  });

  it('locals & variable defaults propagation: resolves local.world_cidr and var.bucket_acl', async () => {
    put('main.tf', [
      'variable "bucket_acl" {',
      '  default = "public-read"',
      '}',
      'locals {',
      '  world_cidrs = ["0.0.0.0/0"]',
      '}',
      'resource "aws_s3_bucket" "b" {',
      '  acl  = var.bucket_acl',
      '  tags = { Env = "prod" }',
      '}',
      'resource "aws_security_group" "sg" {',
      '  ingress {',
      '    from_port   = 6379',
      '    to_port     = 6379',
      '    protocol    = "tcp"',
      '    cidr_blocks = local.world_cidrs',
      '  }',
      '}',
    ].join('\n'));
    const r = await scan(tmp);
    assert.ok(r.checks.some((c) => c.name.startsWith('terraform:public-bucket:')));
    assert.ok(r.checks.some((c) => c.name.startsWith('terraform:open-port:redis:')));
  });

  it('Terraform JSON (*.tf.json): scans structured resources cleanly', async () => {
    put('infra.tf.json', JSON.stringify({
      resource: {
        aws_db_instance: {
          prod: {
            identifier: 'prod-db',
            storage_encrypted: false,
            tags: { Env: 'prod' },
          },
        },
      },
    }));
    const r = await scan(tmp);
    assert.ok(r.checks.some((c) => c.name.startsWith('terraform:unencrypted:aws_db_instance:')));
  });
});
