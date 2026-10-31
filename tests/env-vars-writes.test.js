// envVars: assigning to process.env.X is a write, not a read. A key the program
// only sets is not missing from .env.example; a key it reads still is.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EnvVarsModule = require('../src/modules/env-vars');

async function names(code, file = 'scripts/run.mjs') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-env-wr-'));
  try {
    fs.writeFileSync(path.join(root, '.env.example'), 'DATABASE_URL=\n');
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), code);
    const checks = [];
    await new EnvVarsModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('env-vars:missing-from-example')).map((c) => c.n).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('envVars: writes are not reads', () => {
  it('QUIET: process.env.X = "0"', async () => {
    assert.deepStrictEqual(await names('process.env.GIT_TERMINAL_PROMPT = "0";\nexport const db = process.env.DATABASE_URL;\n'), []);
  });
  it('QUIET: ||= , ??= and delete', async () => {
    const src = 'process.env.TZ_FALLBACK ||= "UTC";\nprocess.env.OTHER_DEFAULT ??= "1";\ndelete process.env.STALE_FLAG;\nexport const db = process.env.DATABASE_URL;\n';
    assert.deepStrictEqual(await names(src), []);
  });
  it('QUIET: bracket write', async () => {
    assert.deepStrictEqual(await names('process.env["NO_COLOR_SET"] = "1";\nexport const db = process.env.DATABASE_URL;\n'), []);
  });
  it('QUIET: Python os.environ["X"] = v', async () => {
    assert.deepStrictEqual(await names('import os\nos.environ["PY_WRITTEN"] = "1"\n', 'tool.py'), []);
  });
  it('FIRES: Python os.environ["X"] read of an undocumented key', async () => {
    assert.deepStrictEqual(await names('import os\nk = os.environ["PY_READ_KEY"]\n', 'tool.py'), ['env-vars:missing-from-example:PY_READ_KEY']);
  });
  it('FIRES: a read of an undocumented key', async () => {
    assert.deepStrictEqual(await names('export const k = process.env.UNDOCUMENTED_KEY;\n'), ['env-vars:missing-from-example:UNDOCUMENTED_KEY']);
  });
  it('FIRES: a comparison is a read, not a write (`=== "1"`)', async () => {
    assert.deepStrictEqual(await names('export const on = process.env.COMPARED_FLAG === "1";\n'), ['env-vars:missing-from-example:COMPARED_FLAG']);
  });
  it('FIRES: a key both written and read elsewhere is still read', async () => {
    const src = 'process.env.BOTH_KEY = "x";\nexport const k = process.env.BOTH_KEY;\n';
    assert.deepStrictEqual(await names(src), ['env-vars:missing-from-example:BOTH_KEY']);
  });
});
