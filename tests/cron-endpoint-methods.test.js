// ============================================================================
// Cron endpoints must accept BOTH GET and POST.
//
// Cron schedulers are heterogeneous:
//   - curl / systemd timers and the queue-drain service issue POST (the real
//     drivers, scripts/deploy/systemd/); a Vercel-style scheduler would issue GET
//   - docs/deploy/VAPRON-DEPLOY.md documents POST for both endpoints
//
// The list of endpoints is read from the drivers that really exist: the
// systemd units that call tick.sh or the drain script. (It used to be read
// from vercel.json, which declared a second driver that was cut off; both
// copies were deleted in GT-F.120.)
//
// /api/watches/tick exported only GET, so every POST scheduler received a
// silent 405 and watches never ran off-Vercel. Verified live against
// gatetest.io on 2026-07-26:
//
//     /api/watches/tick -> HTTP 405
//
// A cron endpoint that 405s the scheduler pointed at it is an invisible
// outage — the scheduler reports "ran", nothing happens, nobody is paged.
// Same failure shape as the cron stopgap that exited 0 while disarmed.
// ============================================================================
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const UNITS_DIR = path.join(ROOT, 'scripts/deploy/systemd');

// Every tick endpoint a real systemd driver hits unattended must tolerate any
// method. (The daily estate sweep is deliberately POST-only and is not a tick.)
function cronPaths() {
  const found = new Set();
  for (const f of fs.readdirSync(UNITS_DIR).filter((n) => n.endsWith('.service'))) {
    const src = fs.readFileSync(path.join(UNITS_DIR, f), 'utf8');
    for (const m of src.matchAll(/tick\.sh\s+(\/api\/[A-Za-z0-9/_-]+\/tick)\b/g)) found.add(m[1]);
    // The drain service hits the worker tick itself (ENDPOINT in queue-drain.js).
    if (/queue-drain\.js/.test(src)) found.add('/api/scan/worker/tick');
  }
  return [...found].sort();
}

function routeFileFor(apiPath) {
  const rel = apiPath.replace(/^\//, '');
  for (const ext of ['ts', 'js']) {
    const p = path.join(ROOT, 'website/app', rel, `route.${ext}`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

describe('cron endpoints accept any scheduler method', () => {
  const paths = cronPaths();

  it('the systemd drivers hit both the worker tick and the watches tick', () => {
    assert.deepStrictEqual(paths, ['/api/scan/worker/tick', '/api/watches/tick']);
  });

  it('control: the drain unit alone is enough to count the worker tick as driven', () => {
    assert.ok(fs.existsSync(path.join(UNITS_DIR, 'gatetest-queue-drain.service')));
    assert.ok(fs.existsSync(path.join(ROOT, 'scripts/deploy/queue-drain.js')));
  });

  for (const apiPath of paths) {
    it(`${apiPath} exports both GET and POST`, () => {
      const file = routeFileFor(apiPath);
      assert.ok(file, `no route file found for ${apiPath}`);
      const src = fs.readFileSync(file, 'utf8');

      const hasGet = /export\s+(?:async\s+function|const)\s+GET\b/.test(src);
      const hasPost = /export\s+(?:async\s+function|const)\s+POST\b/.test(src);

      assert.ok(hasGet, `${apiPath} must export GET — a GET-based scheduler would 405`);
      assert.ok(
        hasPost,
        `${apiPath} must export POST — curl/systemd/GitHub-Actions schedulers and ` +
          'docs/deploy/VAPRON-DEPLOY.md all POST; a GET-only route 405s them silently',
      );
    });

    // Exporting a method is not the same as DOING the work. /api/scan/worker/
    // tick exported GET and returned a self-documenting JSON blob — so a
    // Vercel cron (which issues GET, and which that very blob listed as its
    // first trigger) got a cheerful {"ok":true} on every tick while the queue
    // drained nothing. This test passed throughout, because it only checked
    // the export. A 200 is the one status nobody investigates.
    // Found 2026-07-28 by the readiness probe.
    it(`${apiPath} GET actually does the work, and is auth-gated`, () => {
      const file = routeFileFor(apiPath);
      const src = fs.readFileSync(file, 'utf8');
      const getBody = (src.match(/export\s+async\s+function\s+GET\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/) || [])[1] || '';

      assert.ok(getBody.trim(), `${apiPath}: could not read the GET body`);

      const delegatesToPost = /\breturn\s+POST\s*\(/.test(getBody);
      const doesWorkInline = /authoriz|authoris|getDb\s*\(|sql`/i.test(getBody);
      assert.ok(
        delegatesToPost || doesWorkInline,
        `${apiPath}: GET neither delegates to POST nor does the work itself — it looks like a `
          + 'documentation stub. A GET-based scheduler will report success and drain nothing.',
      );

      // A doc stub is recognisable: it answers 200 with a description and
      // never mentions authorisation.
      const looksLikeDocStub = /endpoint:\s*['"]/.test(getBody) && !delegatesToPost && !doesWorkInline;
      assert.ok(!looksLikeDocStub, `${apiPath}: GET returns a description instead of running the tick`);
    });
  }
});
