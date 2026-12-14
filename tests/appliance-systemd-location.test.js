'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'infra', 'appliance');
const UNIT = path.join(DIR, 'gatetest-appliance.service');

test('appliance systemd unit lives flat in infra/appliance (no systemd/ subdir)', () => {
  assert.ok(fs.existsSync(UNIT), 'gatetest-appliance.service present');
  assert.ok(!fs.existsSync(path.join(DIR, 'systemd')), 'no infra/appliance/systemd/ directory');
});

test('proof doc records the decision and install.sh reads that path', () => {
  const proof = fs.readFileSync(path.join(__dirname, '..', 'docs', 'proofs', 'gt-s33-appliance-offline.md'), 'utf8');
  assert.match(proof, /infra\/appliance\/gatetest-appliance\.service/);
  assert.match(proof, /not moved into `infra\/appliance\/systemd\/`/);
  const install = fs.readFileSync(path.join(DIR, 'install.sh'), 'utf8');
  assert.match(install, /\$\{SCRIPT_DIR\}\/gatetest-appliance\.service/);
});

test('control: a path that does not exist is reported absent', () => {
  assert.ok(!fs.existsSync(path.join(DIR, 'systemd-nope')));
});
