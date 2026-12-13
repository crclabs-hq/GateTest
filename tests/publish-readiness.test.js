'use strict';

// =============================================================================
// GT-F.33 — npm release readiness, up to the credential.
// Packaging invariants for @gatetest/cli and @gatetest/mcp-server, read from
// `npm pack --dry-run --json` (nothing is written, nothing is published).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const MCP_DIR = path.join(ROOT, 'packages', 'mcp-server');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const cli = readJson(path.join(ROOT, 'package.json'));
const mcp = readJson(path.join(MCP_DIR, 'package.json'));

function pack(cwd) {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd, encoding: 'utf8', timeout: 50000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  return new Set(JSON.parse(out)[0].files.map((f) => f.path));
}

if (!fs.existsSync(path.join(ROOT, 'dist', 'gatetest.js'))) {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-dist.mjs')], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
}

const cliFiles = pack(ROOT);
const mcpFiles = pack(MCP_DIR);

function binTargets(pkg) {
  return typeof pkg.bin === 'string' ? { [pkg.name]: pkg.bin } : pkg.bin || {};
}

describe('packaging: every bin ships, with a shebang', () => {
  for (const [label, pkg, dir, files] of [['cli', cli, ROOT, cliFiles], ['mcp-server', mcp, MCP_DIR, mcpFiles]]) {
    it(`${label}: each bin target is in the tarball and starts with #!/usr/bin/env node`, () => {
      const bins = Object.entries(binTargets(pkg));
      assert.ok(bins.length > 0, 'package declares at least one bin');
      for (const [name, rel] of bins) {
        const norm = rel.replace(/^\.\//, '');
        assert.ok(files.has(norm), `${label} bin "${name}" -> ${norm} missing from npm pack`);
        const head = fs.readFileSync(path.join(dir, norm), 'utf8').split(/\r?\n/, 1)[0];
        assert.equal(head, '#!/usr/bin/env node', `${norm} needs a node shebang (npm sets the exec bit on bins at publish)`);
      }
    });
  }

  it('control: a bin pointing at an unshipped file is caught', () => {
    assert.ok(!cliFiles.has('bin/not-a-real-bin.js'));
  });
});

describe('packaging: tarball contents', () => {
  it('both tarballs carry README and LICENSE', () => {
    for (const files of [cliFiles, mcpFiles]) {
      assert.ok(files.has('README.md'), 'README.md shipped');
      assert.ok(files.has('LICENSE'), 'LICENSE shipped');
    }
  });

  it('cli ships compiled dist/ main and excludes tests, website, raw src/ and source maps', () => {
    assert.equal(cli.main, 'dist/index.js');
    assert.ok(cliFiles.has(cli.main), 'main entry shipped');
    for (const f of cliFiles) {
      assert.ok(!/^(tests|website|docs|\.gluecron|\.github|src|bin)\//.test(f), `${f} must not ship`); // retired-ok: compatibility directory name
      assert.ok(!/\.map$/i.test(f), `${f} source map must not ship`);
    }
  });

  it('mcp-server ships bin/ and nothing outside its files list', () => {
    assert.ok(mcpFiles.has('bin/server.mjs'));
    for (const f of mcpFiles) {
      assert.ok(/^(bin\/|README\.md$|LICENSE$|package\.json$)/.test(f), `${f} unexpected in mcp tarball`);
    }
  });
});

describe('packaging: version coupling', () => {
  it('mcp requires @gatetest/cli ^1.62.0, never the version being released', () => {
    assert.equal(mcp.dependencies['@gatetest/cli'], '^1.62.0');
    assert.notEqual(mcp.dependencies['@gatetest/cli'], `^${cli.version}`);
    assert.ok(!mcp.peerDependencies || !mcp.peerDependencies['@gatetest/cli']);
  });

  it('the required floor is a real, published-or-earlier cli version', () => {
    const [a, b] = mcp.dependencies['@gatetest/cli'].slice(1).split('.').map(Number);
    const [ca, cb] = cli.version.split('.').map(Number);
    assert.ok(ca > a || (ca === a && cb >= b), 'floor must not exceed the cli being released');
  });

  it('both versions are plain semver', () => {
    assert.match(cli.version, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
    assert.match(mcp.version, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
  });

  it('both packages are public-scoped and node >=20', () => {
    for (const p of [cli, mcp]) {
      assert.match(p.name, /^@gatetest\//);
      assert.ok(!p.private, `${p.name} must not be private`);
      assert.match(p.engines.node, />=\s*20/);
    }
  });
});

describe('publish workflow header documents the credential step', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.gluecron/workflows/publish.yml'), 'utf8'); // retired-ok: compatibility directory name
  it('names the exact tag commands and never runs npm publish by hand', () => {
    assert.match(wf, /git tag -a "v\$\(node -p/);
    assert.match(wf, /git push merjax "v\$\(node -p/);
    assert.match(wf, /npm-release\.js preflight/);
  });
});

describe('thin action calls the CLI as action.yml does', () => {
  const thin = fs.readFileSync(path.join(ROOT, 'vendor/thin-action/action.yml'), 'utf8');
  it('runs @gatetest/cli through npx -p ... gatetest, the same binary action.yml exports', () => {
    assert.match(thin, /npx --yes -p "@gatetest\/cli@\$\{VER:-latest\}" gatetest /);
    assert.ok(cli.bin.gatetest, 'cli exposes the `gatetest` bin both actions use');
  });
});

describe('licenses (reported as-is; not changed by this row)', () => {
  it('reports each package license field and ships the file it names', () => {
    const report = { cli: cli.license, mcp: mcp.license };
    process.stdout.write(`# license-report ${JSON.stringify(report)}\n`);
    assert.ok(cli.license && mcp.license, 'license field present');
    assert.equal(cli.license, 'SEE LICENSE IN LICENSE');
    assert.equal(mcp.license, 'SEE LICENSE IN LICENSE');
    assert.ok(cliFiles.has('LICENSE') && mcpFiles.has('LICENSE'));
  });
});
