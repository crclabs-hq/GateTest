const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const TerraformModule = require('../src/modules/terraform');

async function scan(root) {
  const r = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  await new TerraformModule().run(r, { projectRoot: root });
  return r;
}
const has = (r, p) => r.checks.filter((c) => c.name.startsWith(p));

describe('terraform: block parsing independent of line breaks', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ri-tf-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const put = (hcl) => fs.writeFileSync(path.join(tmp, 'main.tf'), hcl + '\n');

  it('one-line public-read bucket fires public-bucket', async () => {
    put('resource "aws_s3_bucket" "b" { acl = "public-read" }');
    const hit = has(await scan(tmp), 'terraform:public-bucket:');
    assert.strictEqual(hit.length, 1);
    assert.strictEqual(hit[0].line, 1);
  });

  it('multi-line form still fires (regression control)', async () => {
    put('resource "aws_s3_bucket" "b" {\n  acl = "public-read"\n}');
    const hit = has(await scan(tmp), 'terraform:public-bucket:');
    assert.strictEqual(hit.length, 1);
    assert.strictEqual(hit[0].line, 2);
  });

  it('one-line security group with SSH open to the world fires open-port:ssh', async () => {
    put('resource "aws_security_group" "sg" { ingress { from_port=22 to_port=22 protocol="tcp" cidr_blocks=["0.0.0.0/0"] } }');
    assert.strictEqual(has(await scan(tmp), 'terraform:open-port:ssh:').length, 1);
  });

  it('a private acl stays quiet in one-line form', async () => {
    put('resource "aws_s3_bucket" "b" { acl = "private" }');
    assert.strictEqual(has(await scan(tmp), 'terraform:public-bucket:').length, 0);
  });

  it('one-line SSH restricted to a private CIDR stays quiet', async () => {
    put('resource "aws_security_group" "sg" { ingress { from_port=22 to_port=22 cidr_blocks=["10.0.0.0/8"] } }');
    assert.strictEqual(has(await scan(tmp), 'terraform:open-port:').length, 0);
  });

  it('the attributes inside comments stay quiet', async () => {
    put([
      'resource "aws_s3_bucket" "b" { # acl = "public-read"',
      '  // acl = "public-read"',
      '  /* acl = "public-read" */',
      '  acl = "private"',
      '}',
      'resource "aws_security_group" "sg" {',
      '  # ingress { from_port = 22 to_port = 22 cidr_blocks = ["0.0.0.0/0"] }',
      '}',
    ].join('\n'));
    const r = await scan(tmp);
    assert.strictEqual(has(r, 'terraform:public-bucket:').length, 0);
    assert.strictEqual(has(r, 'terraform:open-port:').length, 0);
  });

  it('the attributes inside a heredoc string stay quiet', async () => {
    put([
      'resource "aws_s3_bucket" "b" {',
      '  description = <<EOT',
      '  acl = "public-read"',
      '  } resource "aws_s3_bucket" "x" {',
      'EOT',
      '  acl = "private"',
      '}',
    ].join('\n'));
    assert.strictEqual(has(await scan(tmp), 'terraform:public-bucket:').length, 0);
  });

  it('braces and comment markers inside strings do not end or hide a block', async () => {
    put([
      'resource "aws_s3_bucket" "b" {',
      '  name = "x}y // not a comment"',
      '  acl = "public-read"',
      '}',
    ].join('\n'));
    assert.strictEqual(has(await scan(tmp), 'terraform:public-bucket:').length, 1);
  });

  it('IAM wildcard inside a heredoc policy still fires', async () => {
    put([
      'resource "aws_s3_bucket_policy" "p" {',
      '  policy = <<POLICY',
      '  {"Statement":[{"Effect":"Allow","Principal":"*"}]}',
      '  POLICY',
      '}',
    ].join('\n'));
    assert.strictEqual(has(await scan(tmp), 'terraform:iam-wildcard:').length, 1);
  });
});
