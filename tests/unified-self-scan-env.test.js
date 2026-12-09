'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildChildEnv } = require('../scripts/ci/unified-self-scan');

describe('[GT-1.4] unified-self-scan: buildChildEnv NODE_PATH wiring', () => {
  it('CONTROL 6: buildChildEnv adds website/node_modules to NODE_PATH when present and leaves it untouched when absent', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-unified-env-'));
    try {
      const absent = buildChildEnv({ NODE_PATH: '/custom/nm' }, '/tmp/r', tmp);
      assert.equal(absent.NODE_PATH, '/custom/nm');
      assert.equal(absent.GATETEST_NO_TELEMETRY, '1');
      assert.equal(absent.GATETEST_REPORT_DIR, '/tmp/r');
      const webNm = path.join(tmp, 'website', 'node_modules');
      fs.mkdirSync(webNm, { recursive: true });
      const withWeb = buildChildEnv({ NODE_PATH: '/custom/nm' }, '/tmp/r', tmp);
      assert.equal(withWeb.NODE_PATH, `/custom/nm${path.delimiter}${webNm}`);
      assert.equal(buildChildEnv({ NODE_PATH: webNm }, '/tmp/r', tmp).NODE_PATH, webNm);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
