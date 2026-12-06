'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { syncRuleStanding } = require('../scripts/sync-rule-standing');

const ROOT = path.resolve(__dirname, '..');

describe('scripts/sync-rule-standing.js', () => {
  it('verifies website/app/data/rule-standing.json and lib/rule-standing.json stay synced', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8');
    const libRaw = fs.readFileSync(path.join(ROOT, 'lib', 'rule-standing.json'), 'utf8');
    assert.equal(webRaw, libRaw, 'committed ledgers must match byte-for-byte');
  });

  it('detects drift when lib/rule-standing.json diverges from website/app/data/rule-standing.json', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sync-rs-'));
    try {
      fs.mkdirSync(path.join(tmp, 'website', 'app', 'data'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'website', 'app', 'data', 'rule-standing.json'), '{"rules":[]}\n');
      fs.writeFileSync(path.join(tmp, 'lib', 'rule-standing.json'), '{"rules":[{"ruleId":"stale"}]}\n');
      const res = syncRuleStanding({ root: tmp, check: true });
      assert.equal(res.ok, false);
      assert.match(res.reason, /differs/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
