const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { assertGrowsLinearly } = require('./helpers/growth-guard');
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

describe('terraform: interpolation with quoted braces', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ri-tf-i-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const put = (hcl) => fs.writeFileSync(path.join(tmp, 'main.tf'), hcl + '\n');

  it('a quoted brace inside ${ } does not close the block early (finding kept)', async () => {
    put([
      'resource "aws_s3_bucket" "b" {',
      '  name = "${lookup(var.m, "k}", "{")}"',
      '  acl = "public-read"',
      '}',
    ].join('\n'));
    assert.strictEqual(has(await scan(tmp), 'terraform:public-bucket:').length, 1);
  });

  it('control: the same interpolation with a private acl stays quiet', async () => {
    put([
      'resource "aws_s3_bucket" "b" {',
      '  name = "${lookup(var.m, "k}", "{")}"',
      '  acl = "private"',
      '}',
    ].join('\n'));
    assert.strictEqual(has(await scan(tmp), 'terraform:public-bucket:').length, 0);
  });
});

describe('terraform: hostile input is parsed in linear time and never throws', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ri-tf-p-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const rep = (s, n) => s.repeat(n);
  // Each shape is a builder of size n (growth, not milliseconds: tests/helpers/growth-guard.js); the large size is the old input.
  const cases = {
    '30k unterminated openers with a body': [(n) => rep('resource "a" "b" {\n  acl = "x"\n', n), 30000],
    '50k bare openers': [(n) => rep('resource "a" "b" {', n), 50000],
    '500k nested braces': [(n) => rep('{', n), 500000],
    'an unterminated string': [(n) => 'resource "a" "b" { x = "' + rep('y', n), 300000],
    'an unterminated heredoc': [(n) => 'resource "a" "b" {\n x = <<EOT\n' + rep('line\n', n), 100000],
    '60k heredocs': [(n) => rep('x = <<E\nb\nE\n', n), 60000], // ~700 KB: under the scan size limit, so it is really parsed
    '100k nested interpolations': [(n) => 'x = "' + rep('${"', n), 100000],
  };
  for (const [name, [build, large]] of Object.entries(cases)) {
    it(`${name} never throws and scales linearly`, async () => {
      fs.writeFileSync(path.join(tmp, 'main.tf'), build(large));
      await assert.doesNotReject(scan(tmp));
      // One scratch directory per size, so the small and the large thunk each scan their own input.
      const dirs = [];
      try {
        await assertGrowsLinearly(assert, name, (n) => {
          const dir = makeTempDir('gt-ri-tf-g-');
          dirs.push(dir);
          fs.writeFileSync(path.join(dir, 'main.tf'), build(n));
          return () => scan(dir);
        }, { sizes: [large / 8, large] });
      } finally { for (const d of dirs) removeTempDir(d); }
    });
  }
});
