// =============================================================================
// CODE QUALITY — console.log in server-side code is the server's logging call
// =============================================================================
// Tallrig main 8cf6e5ab5: all 41 codeQuality findings were console.log, six
// sampled (auth/signup-gate.ts:219, automation/domain-verification-chaser.ts:886)
// and none was a defect: its log IS the systemd journal. Server evidence (a
// server path, or an import only a server can make) moves the finding to info
// in a package nothing imports; client evidence beats it; no evidence keeps
// today's severity; a published package stays covered.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CodeQualityModule = require('../src/modules/code-quality');
const { GateTestConfig } = require('../src/core/config');

async function severityFor(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-clog-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const checks = [];
    const result = {
      addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); },
      addInfo() {},
    };
    // Pass the root to the CONSTRUCTOR. `new GateTestConfig()` defaults to
    // `process.cwd()` and loads THAT directory's .gatetest.json — so a test
    // run from the repo root silently inherits GateTest's own config, whose
    // codeQuality `excludePaths` contains `tests/`. Assigning projectRoot
    // afterwards does not undo the config already loaded.
    //
    // That cost me a debugging detour today: findings for `tests/**` fixtures
    // vanished, which looked exactly like a defect in the change under test
    // and was the harness reading the host repo's exclusions.
    const config = new GateTestConfig(root);
    await new CodeQualityModule().run(result, config);
    const out = {};
    for (const c of checks) {
      if (c.passed || !/console\.log/.test(c.id)) continue;
      // severity undefined means the module left it at the default (error).
      out[c.id.replace(/\\/g, '/')] = c.meta.severity || 'error';
    }
    return out;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}


const PRIVATE_APP = '{"name":"app","private":true}\n';
const PUBLISHED = '{"name":"pkg","version":"1.0.0","main":"lib/index.js"}\n';
const LOG = 'console.log("x");\n';

async function one(files, needle) {
  const sev = await severityFor(files);
  const hit = Object.entries(sev).find(([k]) => k.includes(needle));
  assert.ok(hit, `console.log in ${needle} was not reported at all: ${JSON.stringify(sev)}`);
  return hit[1];
}

describe('console.log - server side is info', () => {
  it('a file importing hono under apps/api', async () => {
    assert.strictEqual(await one({ 'package.json': PRIVATE_APP, 'apps/api/src/gate.ts': `import { Hono } from 'hono';\n${LOG}` }, 'gate.ts'), 'info');
  });
  it('a file importing node:fs outside any server path', async () => {
    assert.strictEqual(await one({ 'package.json': PRIVATE_APP, 'src/auth/gate.ts': `import fs from "node:fs";\n${LOG}` }, 'gate.ts'), 'info');
  });
  it('a file under services/ together with a server import', async () => {
    assert.strictEqual(await one({ 'package.json': PRIVATE_APP, 'services/chaser.ts': `import { Pool } from 'pg';\n${LOG}` }, 'chaser.ts'), 'info');
  });
  it('a require of express', async () => {
    assert.strictEqual(await one({ 'package.json': PRIVATE_APP, 'src/routes/a.js': `const express = require('express');\n${LOG}` }, 'a.js'), 'info');
  });
});

describe('console.log - still reported where it ships to a browser or is imported', () => {
  it('a "use client" component stays a warning even when it imports a server module', async () => {
    assert.strictEqual(await one({ 'package.json': PRIVATE_APP, 'app/page.tsx': `"use client";\nimport fs from "node:fs";\n${LOG}` }, 'page.tsx'), 'warning');
  });
  it('src/components/*.tsx stays a warning, even under a server directory', async () => {
    assert.strictEqual(await one({ 'package.json': PRIVATE_APP, 'src/components/Btn.tsx': `import React from 'react';\n${LOG}` }, 'Btn.tsx'), 'warning');
    assert.strictEqual(await one({ 'package.json': PRIVATE_APP, 'server/components/Btn.tsx': `import fs from 'fs';\n${LOG}` }, 'Btn.tsx'), 'warning');
  });
  it('no evidence either way keeps the warning', async () => {
    assert.strictEqual(await one({ 'package.json': PRIVATE_APP, 'src/util.js': LOG }, 'util.js'), 'warning');
  });
  it('a published package keeps the error even when its file imports node:fs', async () => {
    assert.strictEqual(await one({ 'package.json': PUBLISHED, 'lib/index.js': `const fs = require('node:fs');\nfunction f(){ ${LOG.trim()} }\nmodule.exports=f;\n` }, 'lib/index.js'), 'error');
  });
  it('a string that merely mentions an import is not evidence', async () => {
    assert.strictEqual(await one({ 'package.json': PRIVATE_APP, 'src/util.js': `const doc = "see hono docs";\n${LOG}` }, 'util.js'), 'warning');
  });
});

describe('console.log - shared or client shapes stay warning', () => {
  const W = async (files, n) => assert.strictEqual(await one({ 'package.json': PRIVATE_APP, ...files }, n), 'warning');
  it('apps/web/services/api.ts, a browser client with no server import', () => W({ 'apps/web/services/api.ts': LOG }, 'api.ts'));
  it('services/ with only a path import', () => W({ 'services/a.ts': `import path from 'path';\n${LOG}` }, 'a.ts'));
  it('a shared util importing only path / os / crypto / http', () => W({ 'src/utils.ts': `import path from 'path';\nimport os from "os";\nimport crypto from 'crypto';\nimport http from 'http';\n${LOG}` }, 'utils.ts'));
  it('fs required inside a typeof window branch', () => W({ 'src/lib/io.js': `if (typeof window === 'undefined') { var fs = require("fs"); }\n${LOG}` }, 'io.js'));
  it('typeof window beats a server path', () => W({ 'server/x.js': `import fs from 'node:fs';\nif (typeof window !== 'undefined') {}\n${LOG}` }, 'x.js'));
  it('an electron renderer requiring fs', () => W({ 'src/renderer.js': `const { ipcRenderer } = require('electron');\nconst fs = require('fs');\n${LOG}` }, 'renderer.js'));
  it('"use client" as the second statement, after an import', () => W({ 'app/p.tsx': `import fs from 'node:fs';\n"use client";\n${LOG}` }, 'p.tsx'));
});

describe('console.log - the client-directive probe is linear', () => {
  it('a file opening with hundreds of block comments is judged at once', () => {
    const t = Date.now();
    assert.strictEqual(CodeQualityModule.hasUseClient('/* a */ '.repeat(500) + 'x'), false);
    assert.strictEqual(CodeQualityModule.hasUseClient('// c\n"use client";'), true);
    assert.strictEqual(CodeQualityModule.hasUseClient('import a from "b";\n"use client";\n'), true);
    assert.strictEqual(CodeQualityModule.hasUseClient('const s = "use client";\n'), false);
    assert.ok(Date.now() - t < 1000, 'directive probe is not linear');
  });
});
