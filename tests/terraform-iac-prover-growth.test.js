'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { assertGrowsLinearly } = require('./helpers/growth-guard');
const { scanTerraformSource } = require('../src/core/terraform-iac-prover');

describe('Terraform IaC Prover Linear CPU-Time Growth', () => {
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
