'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ADMIN = path.join(__dirname, '..', 'website', 'app', 'admin');
const read = (...p) => fs.readFileSync(path.join(ADMIN, ...p), 'utf8');
const { fixturesVisible } = require('../website/app/admin/primitives/visible.js');

describe('/admin/primitives fixtures stay out of production', () => {
  it('hidden in production, shown in dev and under the e2e fake upstreams (control pair)', () => {
    assert.strictEqual(fixturesVisible({ NODE_ENV: 'production' }), false);
    assert.strictEqual(fixturesVisible({ NODE_ENV: 'development' }), true);
    assert.strictEqual(fixturesVisible({ NODE_ENV: 'production', GATETEST_E2E_FAKE_UPSTREAMS: '1' }), true);
    assert.strictEqual(fixturesVisible({ NODE_ENV: 'production', GATETEST_E2E_FAKE_UPSTREAMS: '0' }), false);
  });
  it('the page checks the gate before it reads the session', () => {
    const src = read('primitives', 'page.tsx');
    assert.ok(src.indexOf('fixturesVisible(process.env)') < src.indexOf('getAdminLoginFromCookiesAsync(await'));
  });
});

describe('admin copy says what each thing is', () => {
  it('sidebar labels name their pages', () => {
    const shell = read('AdminShell.tsx');
    assert.ok(shell.includes('label: "Tallrig events"') && shell.includes('{ href: "/admin/launch", label: "Launch" }'));
    assert.ok(!shell.includes('label: "Integrations"') && !shell.includes('label: "HN launch"') && !shell.includes('/admin/hn-launch'));
  });
  it('compliance claims an internal inventory, never a certification', () => {
    const src = read('compliance', 'page.tsx');
    assert.ok(/not a certification/.test(src));
    assert.ok(!/Always-audit-ready|SOC2 and HIPAA controls inventory/.test(src));
  });
  it('the health self-test says what runs it', () => {
    assert.ok(/it runs when you press Run self-test/.test(read('health', 'self-test.ts')));
  });
  it('pipeline trace copy names no retired host', () => {
    assert.ok(!/Vercel|Netlify/.test(read('pipeline-trace', 'page.tsx')));
  });
});

describe('/admin/legacy is not a second copy of /admin', () => {
  it('redirects to /admin while the console is off', () => {
    const src = read('legacy', 'page.tsx');
    assert.ok(/if \(!consoleEnabled\(\)\) redirect\("\/admin"\)/.test(src));
  });
});
