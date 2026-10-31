// deployScriptValidator: a quoted filesystem path near the word "probe" or
// "health check" is not a health-check URL (Tallrig #17805: /usr/sbin and
// /opt/vapron/). A path handed to curl/wget/fetch, or following a scheme://
// URL, still is one.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const DeployScriptValidator = require('../src/modules/deploy-script-validator');

async function mismatches(script) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dsv-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts/deploy.sh'), script);
    fs.writeFileSync(path.join(root, 'server.js'), "app.get('/api/health', (req, res) => res.end());\n");
    const checks = [];
    await new DeployScriptValidator().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p).map((c) => c.n);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('deployScriptValidator: paths are not URLs', () => {
  it('QUIET: probe/health-check keyword beside a quoted filesystem path', async () => {
    const sh = '# health check the unit, then probe the box\nhealth_check_path="/usr/sbin"\nprobe_dir="/opt/vapron/"\n';
    assert.deepStrictEqual(await mismatches(sh), []);
  });
  it('QUIET: prose naming a path in backticks after "probe"', async () => {
    assert.deepStrictEqual(await mismatches('# its own probe lives under `/__router/` prefix\n'), []);
  });
  it('QUIET: curl writing to a file is not a probe', async () => {
    assert.deepStrictEqual(await mismatches('curl -sS -o "/opt/vapron/out" http://localhost:3000/api/health\n'), []);
  });
  it('FIRES: a real health-check URL that matches no route', async () => {
    assert.deepStrictEqual(await mismatches('curl http://localhost:3000/ops/status-gone\n'), ['deploy-script-validator:mismatch:/ops/status-gone']);
  });
  it('FIRES: a quoted path passed to curl', async () => {
    assert.deepStrictEqual(await mismatches('curl -fsS "/nope-probe"\n'), ['deploy-script-validator:mismatch:/nope-probe']);
  });
  it('FIRES: a URL-shaped string after a probe keyword', async () => {
    assert.deepStrictEqual(await mismatches('probe http://localhost:3000"/gone"\n'), ['deploy-script-validator:mismatch:/gone']);
  });
});
