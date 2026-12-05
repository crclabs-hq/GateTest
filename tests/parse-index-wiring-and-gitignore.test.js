'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const { ParseIndex } = require('../src/core/parse-index');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { collectSourceFiles, buildImportGraph } = require('../src/core/import-graph');
const { clearScanIgnoreMatcherCache, setIncludeIgnored } = require('../src/core/gitignore');
const { expandOneHop } = require('../src/core/diff-scope');

const SecretsModule = require('../src/modules/secrets');
const CookieSecurityModule = require('../src/modules/cookie-security');
const SecretRotationModule = require('../src/modules/secret-rotation');
const AuthBypassModule = require('../src/modules/auth-bypass');
const PromptSafetyModule = require('../src/modules/prompt-safety');
const CveFeedModule = require('../src/modules/cve-feed');

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

describe('ParseIndex runner/config wiring across all AST modules', () => {
  it('shares one ParseIndex across secrets, cookieSecurity, secretRotation, authBypass, promptSafety, and cveFeed with zero redundant parses', async () => {
    const dir = makeTempDir('gt-parseindex-wiring-');
    const origParse = ParseIndex.prototype.parse;
    const seenInstances = new Set();
    const callsByModule = new Map();
    let activeModule = null;

    ParseIndex.prototype.parse = function patchedParse(filePath, content) {
      seenInstances.add(this);
      if (activeModule) {
        callsByModule.set(activeModule, (callsByModule.get(activeModule) || 0) + 1);
      }
      return origParse.call(this, filePath, content);
    };

    try {
      // Single JS file crafted to exercise AST paths in all 6 modules:
      // - secrets & secretRotation: JS file with assignment
      // - cookieSecurity: res.cookie() call
      // - authBypass: express route handler
      // - promptSafety: OpenAI SDK reference
      // - cveFeed: lodash import + package-lock.json
      const appSource = [
        "const _ = require('lodash');",
        "const OpenAI = require('openai');",
        'const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });',
        "const routeLabel = 'eyJ' + '_profile';",
        'function registerRoutes(app) {',
        "  app.get('/api/profile', (req, res) => {",
        "    res.cookie('sid', 'abc', { httpOnly: true, secure: true, sameSite: 'strict' });",
        '    return res.json({ ok: _.isObject(req.query), client: Boolean(client), routeLabel });',
        '  });',
        '}',
        'module.exports = { registerRoutes };',
      ].join('\n');
      writeFile(dir, 'src/app.js', appSource);
      writeFile(dir, 'package.json', JSON.stringify({
        name: 'fixture-app',
        version: '1.0.0',
        dependencies: { lodash: '4.17.20' },
      }, null, 2));
      writeFile(dir, 'package-lock.json', JSON.stringify({
        name: 'fixture-app',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': { name: 'fixture-app', version: '1.0.0', dependencies: { lodash: '4.17.20' } },
          'node_modules/lodash': { version: '4.17.20' },
        },
      }, null, 2));

      const config = new GateTestConfig(dir);
      const runner = new GateTestRunner(config, {});

      const cveMod = new CveFeedModule();
      // Stub OSV lookup so cveFeed exercises buildSymbolReachabilityIndex locally with zero network egress.
      cveMod._queryOsvChunks = async (deps) => ({
        hits: deps.filter((d) => d.name === 'lodash').map((dep) => ({
          dep,
          osvVulns: [{
            id: 'GHSA-test-0001',
            summary: 'Test advisory to trigger SCA reachability parse',
            severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:N/A:N' }],
            database_specific: { severity: 'MODERATE' },
          }],
        })),
        unchecked: 0,
      });
      cveMod._hydrate = async () => 0;

      const modules = [
        ['secrets', new SecretsModule()],
        ['cookieSecurity', new CookieSecurityModule()],
        ['secretRotation', new SecretRotationModule()],
        ['authBypass', new AuthBypassModule()],
        ['promptSafety', new PromptSafetyModule()],
        ['cveFeed', cveMod],
      ];

      const received = new Map();
      for (const [name, mod] of modules) {
        const origRun = mod.run.bind(mod);
        mod.run = async (result, cfg) => {
          received.set(name, {
            parseIndex: cfg.parseIndex,
            _parseIndex: cfg._parseIndex,
            getParseIndex: cfg.get('parseIndex'),
            getUnderscore: cfg.get('_parseIndex'),
          });
          activeModule = name;
          try {
            return await origRun(result, cfg);
          } finally {
            activeModule = null;
          }
        };
        runner.register(name, mod);
      }

      await runner.run(modules.map(([name]) => name));

      for (const [name] of modules) {
        const entry = received.get(name);
        assert.ok(entry, `module ${name} should have executed`);
        assert.strictEqual(entry.parseIndex, runner._parseIndex, `${name}: config.parseIndex must be runner._parseIndex`);
        assert.strictEqual(entry._parseIndex, runner._parseIndex, `${name}: config._parseIndex must be runner._parseIndex`);
        assert.strictEqual(entry.getParseIndex, runner._parseIndex, `${name}: config.get('parseIndex') must resolve runner._parseIndex`);
        assert.strictEqual(entry.getUnderscore, runner._parseIndex, `${name}: config.get('_parseIndex') must resolve runner._parseIndex`);
        assert.ok((callsByModule.get(name) || 0) >= 1, `${name} should have invoked ParseIndex.parse on src/app.js`);
      }

      assert.strictEqual(seenInstances.size, 1, `expected exactly 1 ParseIndex instance across all 6 modules, saw ${seenInstances.size}`);
      assert.ok(seenInstances.has(runner._parseIndex), 'the sole ParseIndex instance must be runner._parseIndex');

      const stats = runner._parseIndex.stats();
      assert.strictEqual(stats.misses, 1, `src/app.js must be parsed exactly once (got ${stats.misses} misses)`);
      assert.ok(stats.hits >= 5, `expected >= 5 cache hits from the other 5 modules (got ${stats.hits})`);
    } finally {
      ParseIndex.prototype.parse = origParse;
      removeTempDir(dir);
    }
  });

  it('NEGATIVE CONTROL: GateTestConfig.get resolves parseIndex regardless of underscore property form and returns undefined when unset', () => {
    const dir = makeTempDir('gt-parseindex-cfg-');
    try {
      const bare = new GateTestConfig(dir);
      assert.strictEqual(bare.get('parseIndex'), undefined);
      assert.strictEqual(bare.get('_parseIndex'), undefined);

      const idxA = new ParseIndex(dir);
      bare._parseIndex = idxA;
      assert.strictEqual(bare.get('parseIndex'), idxA);
      assert.strictEqual(bare.get('_parseIndex'), idxA);

      const other = new GateTestConfig(dir);
      const idxB = new ParseIndex(dir);
      other.parseIndex = idxB;
      assert.strictEqual(other.get('parseIndex'), idxB);
      assert.strictEqual(other.get('_parseIndex'), idxB);
    } finally {
      removeTempDir(dir);
    }
  });
});

describe('import-graph.js .gitignore compliance', () => {
  it('skips gitignored directories and files by default while keeping tracked sources', () => {
    const dir = makeTempDir('gt-ig-gitignore-');
    clearScanIgnoreMatcherCache();
    try {
      writeFile(dir, '.gitignore', 'scratch-ignored/\n*.generated.js\n');
      writeFile(dir, 'packages/web/.gitignore', 'local-out/\n');
      writeFile(dir, 'src/util.js', 'module.exports = { answer: 42 };\n');
      writeFile(dir, 'src/app.js', "const util = require('./util');\nmodule.exports = util.answer;\n");
      writeFile(dir, 'src/schema.generated.js', "const app = require('./app');\nmodule.exports = app;\n");
      writeFile(dir, 'scratch-ignored/huge.js', "const app = require('../src/app');\nmodule.exports = app;\n");
      writeFile(dir, 'packages/web/index.js', 'module.exports = 1;\n');
      writeFile(dir, 'packages/web/local-out/bundle.js', "const i = require('../index');\nmodule.exports = i;\n");

      const collected = collectSourceFiles(dir).map((f) => path.relative(dir, f).split(path.sep).join('/'));
      assert.deepStrictEqual(collected, ['packages/web/index.js', 'src/app.js', 'src/util.js']);

      const graph = buildImportGraph({ projectRoot: dir });
      const graphRel = graph.files.map((f) => graph.rel(f));
      assert.deepStrictEqual(graphRel, ['packages/web/index.js', 'src/app.js', 'src/util.js']);

      // Diff-scope expansion must also ignore gitignored importers of a changed file
      const scope = expandOneHop(dir, ['src/app.js']);
      assert.ok(!scope.scanSet.includes('scratch-ignored/huge.js'), 'diff scope must not include gitignored directory');
      assert.ok(!scope.scanSet.includes('src/schema.generated.js'), 'diff scope must not include gitignored file');
      assert.ok(scope.scanSet.includes('src/util.js'), 'diff scope must still include tracked importee');
    } finally {
      clearScanIgnoreMatcherCache();
      removeTempDir(dir);
    }
  });

  it('NEGATIVE CONTROL: includeIgnored opt-out and global setIncludeIgnored include gitignored JS files', () => {
    const dir = makeTempDir('gt-ig-include-ignored-');
    clearScanIgnoreMatcherCache();
    try {
      writeFile(dir, '.gitignore', 'scratch-ignored/\n*.generated.js\n');
      writeFile(dir, 'src/app.js', 'module.exports = 1;\n');
      writeFile(dir, 'src/schema.generated.js', 'module.exports = 2;\n');
      writeFile(dir, 'scratch-ignored/huge.js', 'module.exports = 3;\n');

      const withOpt = collectSourceFiles(dir, { includeIgnored: true }).map((f) => path.relative(dir, f).split(path.sep).join('/'));
      assert.ok(withOpt.includes('src/app.js'));
      assert.ok(withOpt.includes('src/schema.generated.js'));
      assert.ok(withOpt.includes('scratch-ignored/huge.js'));

      const graphWithOpt = buildImportGraph({ projectRoot: dir, includeIgnored: true });
      const graphRel = graphWithOpt.files.map((f) => graphWithOpt.rel(f));
      assert.ok(graphRel.includes('scratch-ignored/huge.js'));
      assert.ok(graphRel.includes('src/schema.generated.js'));

      setIncludeIgnored(true);
      try {
        const globalOpt = collectSourceFiles(dir).map((f) => path.relative(dir, f).split(path.sep).join('/'));
        assert.ok(globalOpt.includes('scratch-ignored/huge.js'));
        assert.ok(globalOpt.includes('src/schema.generated.js'));
      } finally {
        setIncludeIgnored(false);
      }
    } finally {
      clearScanIgnoreMatcherCache();
      removeTempDir(dir);
    }
  });
});
