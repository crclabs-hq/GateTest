// forensicStub outcome rules (issue 21430, items 3 and 4). Shapes taken from a
// real defect (issue 21430, item 3/4); every FIRES has a QUIET neighbour.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const ForensicStubModule = require('../src/modules/forensic-stub');

const A = 'command-result-discarded';
const B = 'success-before-deferred-effect';
let tmp;
beforeEach(() => { tmp = makeTempDir('gt-fstub-out-'); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

async function hits(id, src, rel = 'src/svc.ts') {
  const full = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, src.join('\n') + '\n');
  const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  await new ForensicStubModule().run(result, { projectRoot: tmp });
  return result.checks.filter((c) => c.name.startsWith(`forensicStub:${id}:`));
}

describe('forensicStub - command-result-discarded', () => {
  it('fires: the real shape, a stop through a helper with the failure swallowed', async () => {
    const f = await hits(A, [
      'export async function stopTenantScope(unit: string, run: Runner = runCommand): Promise<void> {',
      '  await run(["systemctl", "stop", "--no-block", unit]).catch(failedRun);',
      '}',
    ]);
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'warning');
    assert.strictEqual(f[0].line, 2);
  });
  it('fires: catch(() => {}) on a throwing helper then a "stopped" log', async () => {
    const f = await hits(A, [
      'async function retire(unit) {',
      '  await execa("systemctl", ["stop", unit]).catch(() => {});',
      '  log.info("previous release stopped");',
      '}',
    ]);
    assert.strictEqual(f.length, 1);
  });
  it('fires: a read-back whose own result is discarded too', async () => {
    const f = await hits(A, [
      'async function stopUnit(u) {',
      '  await run(["systemctl", "stop", u]);',
      '  await run(["systemctl", "is-active", u]);',
      '}',
    ]);
    assert.strictEqual(f.length, 1);
  });
  it('fires: stopX returns void after a logged catch', async () => {
    const f = await hits(A, [
      'async function stopWorker(id) {',
      '  await run(["pm2", "stop", id]).catch(log);',
      '}',
    ]);
    assert.strictEqual(f.length, 1);
  });
  it('fires: execFileSync inside an empty catch is swallowed', async () => {
    const f = await hits(A, [
      'function removeDir(d) {',
      '  try { execFileSync("rm", ["-rf", d]); } catch (e) { }',
      '  console.log("removed " + d);',
      '}',
    ]);
    assert.strictEqual(f.length, 1);
  });
  it('quiet: a discarded non-effect command in a non-claiming function', async () => {
    assert.strictEqual((await hits(A, ['async function logStatus() {', '  await exec("git", ["status"]);', '}'])).length, 0);
  });
  it('quiet: exit code tested', async () => {
    assert.strictEqual((await hits(A, [
      'async function stopUnit(u) {',
      '  const r = await run(["systemctl", "stop", u]);',
      '  if (r.exitCode !== 0) throw new Error("no");',
      '}'])).length, 0);
  });
  it('quiet: result returned (also inside an object)', async () => {
    assert.strictEqual((await hits(A, ['function stopUnit(u) {', '  return run(["systemctl", "stop", u]);', '}'])).length, 0);
    assert.strictEqual((await hits(A, [
      'async function stopUnit(u) {', '  return { r: await run(["systemctl", "stop", u]) };', '}'])).length, 0);
  });
  it('quiet: execFileSync throws and is not caught', async () => {
    assert.strictEqual((await hits(A, ['function stopUnit(u) {', '  execFileSync("systemctl", ["stop", u]);', '}'])).length, 0);
  });
  it('quiet: stop then is-active read back and tested', async () => {
    assert.strictEqual((await hits(A, [
      'async function stopUnit(u) {',
      '  await run(["systemctl", "stop", u]);',
      '  const s = await run(["systemctl", "is-active", u]);',
      '  return s.stdout.trim() !== "active";',
      '}'])).length, 0);
  });
  it('quiet: fs existence check read back', async () => {
    assert.strictEqual((await hits(A, [
      'async function removeLink(p) {',
      '  await run(["rm", "-f", p]);',
      '  if (fs.existsSync(p)) throw new Error("still there");',
      '}'])).length, 0);
  });
  it('quiet: best-effort cleanup that claims nothing', async () => {
    assert.strictEqual((await hits(A, [
      'async function cleanupBestEffort(d) {', '  await run(["rm", "-rf", d]).catch(() => {});', '}'])).length, 0);
  });
  it('quiet: a best-effort comment with no claim, in a non-claiming function', async () => {
    assert.strictEqual((await hits(A, [
      'async function tidy(d) {', '  await run(["rm", "-rf", d]); // best effort', '}'])).length, 0);
  });
  it('quiet: promisified exec awaited without a catch throws on failure', async () => {
    assert.strictEqual((await hits(A, ['async function stopUnit(u) {', '  await execFile("systemctl", ["stop", u]);', '}'])).length, 0);
  });
  it('quiet: local helper that throws on non-zero', async () => {
    assert.strictEqual((await hits(A, [
      'async function sh(args) { const r = await spawnIt(args); if (r.code) throw new Error("x"); return r; }',
      'async function stopUnit(u) {', '  await sh(["systemctl", "stop", u]);', '}'])).length, 0);
  });
  it('quiet: a later call through the same runner whose output is read (state read back)', async () => {
    assert.strictEqual((await hits(A, [
      'async function stopAll(run, found) {',
      '  await run(["systemctl", "stop", ...found]).catch(fail);',
      '  const again = await run(LIST_SCOPES).catch(fail);',
      '  return again.stdout.length === 0;',
      '}'])).length, 0);
  });
  it('quiet: a rejecting local helper in a try whose catch reports the failure', async () => {
    assert.strictEqual((await hits(A, [
      'function runWithTimeout(cmd, args) { return new Promise((resolve, reject) => { spawn(cmd, args).on("close", (c) => (c ? reject(new Error("x")) : resolve())); }); }',
      'async function stopSlot(port, deps) {',
      '  try {',
      '    await runWithTimeout("systemctl", ["stop", `web@${port}`]);',
      '    deps.log("info", "slot stopped");',
      '  } catch (err) {',
      '    deps.log("warn", "slot stop failed");',
      '  }',
      '}'])).length, 0);
  });
  it('quiet: test files', async () => {
    assert.strictEqual((await hits(A, ['async function stopUnit(u) {', '  await run(["systemctl", "stop", u]);', '}'], 'src/svc.test.ts')).length, 0);
  });
  it('quiet: forensic-ok on the line', async () => {
    assert.strictEqual((await hits(A, [
      'async function stopUnit(u) {', '  await run(["systemctl", "stop", u]); // forensic-ok', '}'])).length, 0);
  });
});

describe('forensicStub - success-before-deferred-effect', () => {
  it('fires: the real shape, a stop inside a timer and a caller that says drained', async () => {
    const f = await hits(B, [
      'export function drainProcess(app: string): void {',
      '  setTimeout(() => {',
      '    execFileSync("systemctl", ["stop", app]);',
      '  }, 10_000);',
      '}',
      'async function retire(app: string, dir: string) {',
      '  drainProcess(app);',
      '  log.info(`the previous release ${app} is drained and stopped`);',
      '  rmSync(dir, { recursive: true });',
      '}',
    ]);
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].line, 7);
  });
  it('fires: awaiting an async F that only schedules covers nothing', async () => {
    const f = await hits(B, [
      'async function stopServer(s) {', '  setTimeout(() => { s.server.close(); }, 500);', '}',
      'async function go(s) {', '  await stopServer(s);', '  console.log("server stopped");', '}',
    ]);
    assert.strictEqual(f.length, 1);
  });
  it('fires: an un-awaited chain is a deferral', async () => {
    const f = await hits(B, [
      'function killLater(c) {', '  wait(100).then(() => { c.kill(); });', '}',
      'function go(c) {', '  killLater(c);', '  return "killed";', '}',
    ]);
    assert.strictEqual(f.length, 1);
  });
  it('fires: follow-on delete of the directory with no past-tense text', async () => {
    const f = await hits(B, [
      'function stopApp(a) {', '  setTimeout(() => process.kill(a.pid), 1000);', '}',
      'function swap(a, dir) {', '  stopApp(a);', '  fs.rmSync(dir, { recursive: true });', '}',
    ]);
    assert.strictEqual(f.length, 1);
  });
  it('quiet: F returns the promise that resolves after the effect', async () => {
    assert.strictEqual((await hits(B, [
      'function stopApp(a) {',
      '  return new Promise((resolve) => setTimeout(() => { process.kill(a.pid); resolve(); }, 10));',
      '}',
      'async function go(a) {', '  await stopApp(a);', '  log("stopped");', '}'])).length, 0);
  });
  it('quiet: the caller speaks in the future or progressive tense', async () => {
    assert.strictEqual((await hits(B, [
      'function stopApp(a) {', '  setTimeout(() => process.kill(a.pid), 10);', '}',
      'function go(a) {', '  stopApp(a);', '  log("stopping the old release; it will stop in 10s");', '  log(`stop scheduled`);', '}'])).length, 0);
  });
  it('quiet: SIGTERM now, SIGKILL later, log says sent SIGTERM', async () => {
    assert.strictEqual((await hits(B, [
      'function stopProc(m) {', '  m.process.kill("SIGTERM");', '  setTimeout(() => { m.process.kill("SIGKILL"); }, 10_000);', '}',
      'function go(m) {', '  stopProc(m);', '  log("sent SIGTERM");', '}'])).length, 0);
  });
  it('quiet: a debounce helper', async () => {
    assert.strictEqual((await hits(B, [
      'function debounce(fn, n) {', '  let t;', '  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), n); };', '}',
      'function go() {', '  debounce(save, 10);', '  log("saved and removed");', '}'])).length, 0);
  });
  it('quiet: another await sits between the call and the claim', async () => {
    assert.strictEqual((await hits(B, [
      'function stopApp(a) {', '  setTimeout(() => process.kill(a.pid), 10);', '}',
      'async function go(a) {', '  stopApp(a);', '  await sleep(11_000);', '  log("stopped");', '}'])).length, 0);
  });
  it('quiet: negated outcome and test files', async () => {
    const src = [
      'function stopApp(a) {', '  setTimeout(() => process.kill(a.pid), 10);', '}',
      'function go(a) {', '  stopApp(a);', '  log("not stopped yet");', '}'];
    assert.strictEqual((await hits(B, src)).length, 0);
    src[5] = '  log("stopped");';
    assert.strictEqual((await hits(B, src, 'src/a.test.js')).length, 0);
  });
});
