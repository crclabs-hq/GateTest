// forensicStub outcome rules (issue 21430, items 3 and 4). Shapes taken from a
// real defect (issue 21430, item 3/4); every FIRES has a QUIET neighbour.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { assertGrowsLinearly } = require('./helpers/growth-guard');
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

// ---- round 2 (review of f41dca27): methods, caller claims, argv variables, runner rules, cost ----
const fires = async (id, src, n = 1, rel) => assert.strictEqual((await hits(id, src, rel)).length, n);
const quiet = async (id, src, rel) => fires(id, src, 0, rel);

describe('forensicStub outcome - methods and properties', () => {
  it('fires: class method with a claiming name', async () => fires(A, [
    'class S {', '  async stopUnit(u: string): Promise<void> {', '    await this.run(["systemctl", "stop", u]).catch(() => {});', '  }', '}']));
  it('fires: object-literal method and property arrow with a past-tense log', async () => {
    await fires(A, ['const svc = {', '  async retire(u) {', '    await run(["systemctl","stop",u]).catch(()=>{});', '    log("stopped");', '  },', '};']);
    await fires(A, ['const svc = {', '  retire: async (u) => {', '    await run(["systemctl","stop",u]).catch(()=>{});', '    log("stopped");', '  },', '};']);
  });
  it('fires: private static method; quiet: the same with a non-claiming name', async () => {
    await fires(A, ['class S {', '  private static async removeDir(d: string) {', '    await run(["rm", "-rf", d]).catch(() => {});', '  }', '}']);
    await quiet(A, ['class S {', '  private static async tidy(d: string) {', '    await run(["rm", "-rf", d]).catch(() => {});', '  }', '}']);
  });
  it('fires (B): method whose timer is the only effect, called as this.m()', async () => fires(B, [
    'class S {', '  stopApp(a) { setTimeout(() => process.kill(a.pid), 10); }', '  go(a) { this.stopApp(a); log("stopped"); }', '}']));
  it('quiet (B): x.stopApp(a) on another object is not the same function', async () => quiet(B, [
    'function stopApp(a){ setTimeout(() => process.kill(a.pid), 5); }', 'function go(a, other){ other.stopApp(a); log("stopped"); }']));
});

describe('forensicStub outcome - a claim made only by the caller', () => {
  it('fires: helper with a neutral name, caller says stopped (reported at the helper)', async () => {
    const f = await hits(A, [
      'async function halt(u) {', '  await run(["systemctl","stop",u]).catch(() => {});', '}',
      'async function retire(u) {', '  await halt(u);', '  log.info("stopped " + u);', '}']);
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].line, 2);
    assert.match(f[0].message, /caller \(line 5\)/);
  });
  it('fires: caller deletes the directory the process runs from', async () => fires(A, [
    'async function halt(u) {', '  await run(["systemctl","stop",u]).catch(() => {});', '}',
    'async function swap(u, dir) {', '  await halt(u);', '  fs.rmSync(dir, { recursive: true });', '}']));
  it('quiet: caller speaks in the future tense, or the helper returns its result', async () => {
    await quiet(A, ['async function halt(u) {', '  await run(["systemctl","stop",u]).catch(() => {});', '}',
      'async function retire(u) {', '  await halt(u);', '  log.info("will stop " + u);', '}']);
    await quiet(A, ['async function halt(u) {', '  const r = await run(["systemctl","stop",u]);', '  return r.exitCode === 0;', '}',
      'async function retire(u) {', '  await halt(u);', '  log.info("stopped " + u);', '}']);
  });
});

describe('forensicStub outcome - the argument list built in a variable', () => {
  it('fires: argv tail in a const array, and the whole argv in a const array', async () => {
    await fires(A, ['async function stopUnit(unit) {', '  const args = ["stop", unit];', '  await run("systemctl", args);', '}']);
    await fires(A, ['async function stopUnit(unit) {', '  const argv = ["systemctl", "stop", unit];', '  await run(argv).catch(() => {});', '}']);
  });
  it('quiet: the array names a read verb, or another function declares it', async () => {
    await quiet(A, ['async function stopUnit(unit) {', '  const args = ["is-active", unit];', '  await run("systemctl", args);', '}']);
    await quiet(A, ['async function stopUnit(unit) {', '  await run(argv);', '}', 'const argv = ["systemctl", "stop", "x"];']);
  });
});

describe('forensicStub outcome - promisified runners and what counts as the command', () => {
  it('quiet: execAsync / execFileP / promisify() ids / execa.sync awaited or sync without a catch', async () => {
    await quiet(A, ['async function stopContainer(id) {', '  await execAsync(`docker stop ${id}`);', '  log("stopped");', '}']);
    await quiet(A, ['async function killOrphans() {', '  await execFileP("pkill", ["-f", "w"]);', '  log("killed");', '}']);
    await quiet(A, ['const sh2 = promisify(execFile);', 'async function removeDir(d) {', '  await sh2("rm", ["-rf", d]);', '  log("removed");', '}']);
    await quiet(A, ['function removeAll() {', '  execa.sync("rm", ["-rf", "x"]);', '  console.log("removed");', '}']);
  });
  it('fires: the same promisified runners with the failure swallowed', async () => {
    await fires(A, ['async function stopContainer(id) {', '  await execAsync(`docker stop ${id}`).catch(() => {});', '  log("stopped");', '}']);
    await fires(A, ['const sh2 = promisify(execFile);', 'async function removeDir(d) {', '  await sh2("rm", ["-rf", d]).catch(() => {});', '}']);
  });
  it('quiet: a $ template throws by default, fires once the file configures nothrow', async () => {
    await quiet(A, ['async function removeDir(d) {', '  await $`rm -rf ${d}`;', '  console.log("removed");', '}']);
    await fires(A, ['async function removeDir(d) {', '  await $`rm -rf ${d}`.nothrow();', '  console.log("removed");', '}']);
  });
  it('quiet: log, expect, assert and check calls are never the command', async () => {
    await quiet(A, ['function killWorker(w) {', '  console.log("kill the worker " + w.id);', '}']);
    await quiet(A, ['function removeNote() { log("rm -rf of the temp dir is skipped"); return "removed"; }']);
    await quiet(A, ['async function stopUnit(u) {', '  expect(await run(["systemctl","stop",u])).toBe(0);', '  log("stopped");', '}']);
    await quiet(A, ['function stopUnit(u) {', '  check(spawnSync("systemctl", ["stop", u]));', '  console.log("stopped");', '}']);
    await quiet(A, ['async function stopUnit(u) {', '  assert.equal((await run(["systemctl","stop",u])).code, 0);', '}']);
  });
  it('fires with an honest note when the runner is imported', async () => {
    const f = await hits(A, ['import { sh } from "./shell";', 'async function stopUnit(u) {', '  await sh("systemctl", ["stop", u]);', '  log.info("stopped");', '}']);
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /not defined in this file/);
  });
  it('names an anonymous function as one', async () => {
    const f = await hits(A, ['export default async (u) => {', '  await run(["systemctl","stop",u]).catch(()=>{});', '  log("stopped");', '};']);
    assert.match(f[0].message, /an anonymous function/);
  });
});

describe('forensicStub outcome - catch blocks and claims', () => {
  it('quiet: a catch that reports through the result', async () => {
    await quiet(A, ['function stopUnit(u) {', '  try { execFileSync("systemctl", ["stop", u]); return true; } catch { return false; }', '}']);
    await quiet(A, ['function removeDir(d) {', '  let ok = true;', '  try { execSync("rm -rf " + d); } catch (e) { ok = false; }', '  return ok;', '}']);
    await quiet(A, ['function stopUnit(u) {', '  try { execFileSync("systemctl", ["stop", u]); } catch (e) { process.exitCode = 1; }', '}']);
    await quiet(A, ['function stopUnit(u) {', '  try { execSync("systemctl stop " + u); } catch (e) { throw new Error("stop failed"); }', '  log("stopped");', '}']);
  });
  it('fires: a catch that only logs, with a claiming name or a later claim', async () => {
    await fires(A, ['function stopUnit(u) {', '  try { execFileSync("systemctl", ["stop", u]); } catch (e) { logger.warn(e); }', '}']);
    await fires(A, ['function drop(u) {', '  try { execSync("systemctl stop " + u); } catch (e) { console.error(e); }', '  console.log("stopped");', '}']);
  });
  it('quiet: a claiming name is void when the body reports failure afterwards', async () => {
    await quiet(A, ['async function stopUnit(u) {', '  await run(["systemctl","stop",u]).catch(()=>{});', '  throw new Error("unit could not be stopped");', '}']);
    await quiet(A, ['async function stopUnit(u) {', '  await run(["systemctl","stop",u]).catch(()=>{});', '  log.warn("unit not stopped");', '}']);
  });
  it('best-effort: quiet only because of the exemption; fires once a later log claims removal', async () => {
    await quiet(A, ['async function removeTempBestEffort(d) {', '  await run(["rm", "-rf", d]).catch(() => {});', '}']);
    await fires(A, ['async function removeTempBestEffort(d) {', '  await run(["rm", "-rf", d]).catch(() => {});', '  log("removed " + d);', '}']);
    await fires(A, ['async function removeTemp(d) {', '  await run(["rm", "-rf", d]).catch(() => {});', '}']);
  });
});

describe('forensicStub outcome - deferred effects, more cases', () => {
  it('quiet (B): a past-tense log inside an exit/close callback', async () => quiet(B, [
    'function drain(s){ setTimeout(() => process.kill(s.pid), 5); }', 'function go(s){ drain(s); s.on("exit", () => log("closed")); }']));
  it('fires (B): setInterval and process.nextTick are deferrals', async () => {
    await fires(B, ['function stopApp(a) { setInterval(() => process.kill(a.pid), 10); }', 'function go(a){ stopApp(a); log("stopped"); }']);
    await fires(B, ['function drain(app) {', '  process.nextTick(() => { execSync("systemctl stop " + app); });', '}', 'function go(app){ drain(app); log("drained"); }']);
  });
});

// The sampler climbs the window until the large run costs `targetMs` of CPU and keeps the minimum of at least two rounds; the
// defaults (100 ms, 5 runs, 400 ms budget) cost this file over 40 s of wall clock on a box at load 150. A quadratic
// term shows at any window, so the lighter settings keep the verdict (planted L^2/64 term in scanOutcome: caught by both the defaults and these settings; L^2/256: caught by neither).
const LIGHT = { targetMs: 30, runs: 3, samplingBudgetMs: 150 };

describe('forensicStub outcome - cost on hostile files', () => {
  // Machine-independent (Doctrine 8, 14): the rule's CPU time at two input sizes must not grow faster than
  // size^1.5, instead of a wall-clock bound that fails on a loaded runner. Input is built outside the clock.
  const cases = {
    'short functions': (n) => Array.from({ length: n }, (_, i) => `function f${i}(a){ return a+${i}; }`).join('\n') + '\n/* systemctl */',
    'unterminated calls': (n) => '/* systemctl */ ' + 'f('.repeat(n * 2),
    'arrows': (n) => '/* systemctl */ ' + '(a)=>'.repeat(n),
    'function and spaces': (n) => '/* systemctl */ function' + ' '.repeat(n) + 'x',
    'function lt': (n) => '/* systemctl */ ' + 'function <'.repeat(n),
  };
  for (const [name, build] of Object.entries(cases)) {
    it(`does not grow super-linearly: ${name}`, async () => {
      const m = await assertNotSuperlinear(assert, name, (n) => { const src = build(n); return () => hits(A, [src]); }, { sizes: [2500, 20000], ...LIGHT });
      assert.strictEqual(m.superlinear, false, `${name}: cost ratio ${m.ratio} against limit ${m.limit}`);
    });
  }
});

// ---- round 3 (re-review of 494d4391): catches that end the run, SQL/regex receivers, scaled budget, Promise.all ----
describe('forensicStub outcome - a catch that ends the run is not swallowing', () => {
  const stop = (catchBody, pre = '') => [...(pre ? [pre] : []), 'function stopUnit(u) {', `  try { execSync("systemctl stop " + u); } catch (e) { ${catchBody} }`, '  log("stopped");', '}'];
  it('quiet: process.exit in the catch, with and without a log first', async () => {
    await quiet(A, stop('console.error(e); process.exit(1);'));
    await quiet(A, ['function stopUnit(u) { try { execSync("systemctl stop " + u); } catch (e) { process.exit(1); } }']);
  });
  it('quiet: Deno.exit, process.abort', async () => {
    await quiet(A, stop('Deno.exit(1);'));
    await quiet(A, stop('process.abort();'));
  });
  it('quiet: a same-file helper whose body ends in throw or an exit', async () => {
    await quiet(A, stop('die(e);', 'function die(e){ throw e; }'));
    await quiet(A, stop('fail(e);', 'function fail(e){ console.error(e); process.exit(1); }'));
  });
  it('quiet: a never-returning helper named fail/die/fatal that is imported (cannot be read: treated as honest)', async () => {
    await quiet(A, stop('fail(e);', 'import { fail } from "./util";'));
    await quiet(A, stop('fatal(e);'));
  });
  it('quiet: .catch(die) and .catch with an exit on a promise chain', async () => {
    await quiet(A, ['async function stopUnit(u) {', '  await execAsync("systemctl stop " + u).catch(die);', '  log("stopped");', '}']);
    await quiet(A, ['async function stopUnit(u) {', '  await execAsync("systemctl stop " + u).catch((e) => { process.exit(1); });', '  log("stopped");', '}']);
  });
  it('fires: a same-file fail that only logs, a conditional exit, a helper that only sometimes throws', async () => {
    await fires(A, stop('fail(e);', 'function fail(e){ console.error(e); }'));
    await fires(A, stop('if (verbose) process.exit(1);'));
    await fires(A, stop('die(e);', 'function die(e){ if (e.fatal) throw e; }'));
  });
});

describe('forensicStub outcome - SQL and regex receivers are not runners', () => {
  it('quiet: conn.run / db.exec with SQL words, regex exec', async () => {
    await quiet(A, ['async function killQuery(conn) {', '  await conn.run("kill query 5").catch(() => {});', '  log("killed");', '}']);
    await quiet(A, ['function removeNote(re) {', '  re.exec("rm -rf x");', '  log("removed");', '}']);
    await quiet(A, ['function removeNote(regex) {', '  regex.exec("rm -rf x");', '  return "removed";', '}']);
    await quiet(A, ['async function killQuery(x) {', '  await x.exec("kill query 5").catch(() => {});', '  log("killed");', '}']);
  });
  it('fires: this.run with a flagged command string, other-receiver exec with flags', async () => {
    await fires(A, ['async function killWorkers() {', '  await this.run("pkill -f worker").catch(() => {});', '}']);
    await fires(A, ['async function removeTemp(x) {', '  await x.exec("rm -rf /tmp/x").catch(() => {});', '}']);
  });
});

describe('forensicStub outcome - the budget scales with the file', () => {
  const defect = ['async function stopLate(u) {', '  await run(["systemctl", "stop", u]).catch(() => {});', '}'];
  it('fires: a real defect after 200 assigned state-changing calls', async () => {
    const bulk = Array.from({ length: 200 }, (_, i) => `async function work${i}(u) { const r = await run(["rm", "-f", u]); log("ok" + i); }`);
    await fires(A, [...bulk, ...defect]);
  });
  it('fires: a real defect after 20,000 short functions', async () => {
    const bulk = Array.from({ length: 20000 }, (_, i) => `function f${i}(a){ return a+${i}; }`);
    await fires(A, [...bulk, ...defect]);
  });
  it('fires: a real defect after 14,000 assigned calls inside ONE function (0.6 MB)', async () => {
    const bulk = (n) => ['async function big(u) {', ...Array.from({ length: n }, (_, i) => `  const r${i} = await run(["rm", "-f", u]);`), '}'];
    await fires(A, [...bulk(14000), ...defect]);
    // Growth, not milliseconds (tests/helpers/growth-guard.js): 8x the calls must cost about 8x, and the defect is still found each time. No size climb (maxEscalation: 1): a climbed file would pass the scan size ceiling and read 0 hits.
    await assertGrowsLinearly(assert, 'assigned calls inside one function', (n) => { const src = [...bulk(n), ...defect]; return () => fires(A, src); }, { sizes: [1750, 14000], maxEscalation: 1 });
  });
  it('counts a file the rules could not read once in the summary', async () => {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/open.js'), 'function stopUnit(u) {\n  run(["systemctl","stop",u]);\n');
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await new ForensicStubModule().run(result, { projectRoot: tmp });
    const sum = result.checks.find((c) => c.name === 'forensicStub:summary');
    assert.match(sum.message, /could not fully read 1 file\(s\)/);
  });
});

describe('forensicStub outcome - Promise.all elements', () => {
  it('fires: discarded Promise.all of stops in a claiming function; allSettled always swallows', async () => {
    await fires(A, ['async function stopBoth(a, b) {', '  await Promise.all([run(["systemctl","stop",a]), run(["systemctl","stop",b])]);', '}'], 2);
    await fires(A, ['async function stopBoth(a) {', '  await Promise.allSettled([execAsync("docker stop " + a)]);', '}']);
  });
  it('quiet: the results are destructured and tested', async () => quiet(A, [
    'async function stopBoth(a, b) {',
    '  const [x, y] = await Promise.all([run(["systemctl","stop",a]), run(["systemctl","stop",b])]);',
    '  if (x.code || y.code) throw new Error("no");', '}']));
  it('quiet: throwing promisified runners inside Promise.all', async () => quiet(A, [
    'async function stopBoth(a, b) {', '  await Promise.all([execAsync("docker stop " + a), execAsync("docker stop " + b)]);', '}']));
});

// ---- round 4 (third review of 8c5ae1c3): receivers of never-returning names, conditional inline handlers, remote commands, budget pin ----
describe('forensicStub outcome - only a bare, unreadable fail/die/... is trusted to stop the run', () => {
  const stop = (c, pre) => [...(pre ? [pre] : []), 'function stopUnit(u) {', `  try { execSync("systemctl stop " + u); } catch (e) { ${c} }`, '  log("stopped");', '}'];
  for (const c of ['controller.abort();', 'ac.abort();', 'res.fail(e);', 'logger.fatal(e);', 'log.fatal(e);', 'this.logger.fatal(e);', 't.fail();', 'obj.die(e);', 'foo.bail(e);', 'abort(e);']) {
    it(`fires: catch { ${c} } then "stopped"`, async () => fires(A, stop(c)));
  }
  it('quiet: assert.fail / expect.fail throw', async () => {
    await quiet(A, stop('assert.fail(e);'));
    await quiet(A, stop('expect.fail(e);'));
  });
  it('quiet: process.abort and bare imported die/panic stay honest', async () => {
    await quiet(A, stop('process.abort();'));
    await quiet(A, stop('panic(e);'));
  });
  it('quiet: this.m() resolving to a same-file method that ends in a throw; fires when it only logs', async () => {
    await quiet(A, ['class S {', '  die(e) { throw e; }', '  stopUnit(u) {', '    try { execSync("systemctl stop " + u); } catch (e) { this.die(e); }', '    log("stopped");', '  }', '}']);
    await fires(A, ['class S {', '  die(e) { console.error(e); }', '  stopUnit(u) {', '    try { execSync("systemctl stop " + u); } catch (e) { this.die(e); }', '    log("stopped");', '  }', '}']);
  });
});

describe('forensicStub outcome - an inline .catch handler is judged by the same unconditional rule', () => {
  const chain = (h) => ['async function stopUnit(u) {', `  await execAsync("systemctl stop " + u).catch(${h});`, '  log("stopped");', '}'];
  it('fires: conditional exits in block and expression handlers', async () => {
    await fires(A, chain('(e) => { if (e.code) process.exit(1); }'));
    await fires(A, chain('(e) => { if (e.code) { process.exit(1); } }'));
    await fires(A, chain('(e) => e.code && process.exit(1)'));
    await fires(A, chain('(e) => e.code ? process.exit(1) : null'));
  });
  it('quiet: unconditional exit, expression-bodied exit, and a rethrow', async () => {
    await quiet(A, chain('(e) => { console.error(e); process.exit(1); }'));
    await quiet(A, chain('(e) => process.exit(1)'));
    await quiet(A, chain('(e) => { throw e; }'));
  });
});

describe('forensicStub outcome - remote commands', () => {
  it('fires: an SSH-style conn.exec whose callback ignores the error, then "stopped"', async () => {
    await fires(A, ['function stopNginx(conn) {', '  conn.exec("systemctl stop nginx", (err, stream) => { });', '  console.log("stopped");', '}']);
    await fires(A, ['function stopNginx(client) {', '  client.exec("docker stop web", () => {});', '}']);
  });
  it('quiet: the callback tests err, or reads the exit code', async () => {
    await quiet(A, ['function stopNginx(conn) {', '  conn.exec("systemctl stop nginx", (err, stream) => { if (err) throw err; });', '  console.log("stopped");', '}']);
    await quiet(A, ['function stopNginx(conn) {', '  conn.exec("systemctl stop nginx", (err, stream) => {', '    stream.on("close", (code) => { if (code) fail(code); });', '  });', '  console.log("stopped");', '}']);
  });
  it('fires: an arrow that merely maps the arguments is not a result callback (the preview-gc shape)', async () => fires(A, [
    'async function main(units) {', '  await run(["systemctl", "disable", "--now", ...units.map((u) => u.unit)]);', '  log("preview-gc.removed");', '}']));
  it('quiet: SQL and regex subjects stay quiet', async () => {
    await quiet(A, ['async function killQuery(conn) {', '  await conn.run("kill query 5").catch(() => {});', '  log("killed");', '}']);
    await quiet(A, ['function removeNote(re) {', '  re.exec("systemctl stop x");', '  log("removed");', '}']);
  });
});

describe('forensicStub outcome - the budget formula is pinned', () => {
  it('fires: a real defect after 5,000 status/stop pairs that all need read-back scans (a constant 4e6 budget loses it)', async () => {
    const bulk = ['async function big(u) {'];
    for (let i = 0; i < 5000; i += 1) { bulk.push(`  const a${i} = await run(["rm", "-f", u]);`, `  const s${i} = await run(["systemctl", "status", u]);`); }
    bulk.push('}');
    await fires(A, [...bulk, 'async function stopLate(u) {', '  await run(["systemctl", "stop", u]).catch(() => {});', '}']);
  });
});

// ---- review of 61169366 (2026-11-16): work grew with nesting depth; a callback passed by name was read as discarded ----
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { scanOutcome } = require('../src/modules/forensic-stub-outcome');
const OutcomeCalls = require('../src/modules/forensic-stub-outcome-calls');

// D nested named functions, each scheduling an effect and calling the next, around K plain calls in the innermost.
const nestedDeferred = (d, k) => {
  let s = '';
  for (let i = 0; i < d; i += 1) s += `function f${i}(){ f${i + 1}(); setTimeout(() => { process.kill(1) });\n`;
  return s + 'x();\n'.repeat(k) + '}\n'.repeat(d);
};
// D nested anonymous arrows that close before K calls in the same outer function.
const nestedThenCalls = (d, k) => 'function outer(){ exec("systemctl stop a");\n' + '(() => {\n'.repeat(d) + '})();\n'.repeat(d) + 'exec("ls");\n'.repeat(k) + '}\n';

describe('forensicStub outcome - work is linear in the file, not in nesting depth x calls', () => {
  it('count: runner and command checks per file grow linearly with D nested functions around 20*D calls', async () => {
    const count = (n) => {
      let steps = 0;
      const saved = { isRunner: OutcomeCalls.isRunner, commandOf: OutcomeCalls.commandOf };
      OutcomeCalls.isRunner = (...a) => { steps += 1; return saved.isRunner(...a); };
      OutcomeCalls.commandOf = (...a) => { steps += 1; return saved.commandOf(...a); };
      try {
        const src = nestedDeferred(n, 20 * n);
        scanOutcome(src, src, { notChecked: 0 });
      } finally {
        Object.assign(OutcomeCalls, saved);
      }
      return steps;
    };
    await assertNotSuperlinear(assert, 'nested deferred functions', null, { sizes: [50, 400], count });
  });
  it('cpu: calls after a deep nest of closed arrows do not each walk the nest', async () => {
    await assertNotSuperlinear(assert, 'calls after a closed nest', (n) => {
      const src = nestedThenCalls(n, 20 * n);
      return () => scanOutcome(src, src, { notChecked: 0 });
    }, { sizes: [100, 800], ...LIGHT });
  });
  it('still fires on the deferred-effect shape after the change', async () => {
    await fires(B, [
      'function stopOld() { setTimeout(() => { process.kill(oldPid); }, 5000); }',
      'async function deploy() {',
      '  stopOld();',
      '  log.info("old release stopped");',
      '}',
    ]);
  });
});

describe('forensicStub outcome - a result callback passed by name is a checked result', () => {
  it('quiet: execFile forwards its result to the caller\'s cb', async () => {
    await quiet(A, ['function stopService(name, cb) { execFile("systemctl", ["stop", name], cb); }']);
  });
  it('quiet: exec forwards its result to done', async () => {
    await quiet(A, ['function killWorker(pid, done) { exec("kill " + pid, done); }']);
  });
  it('quiet: a same-file named handler that tests its error argument', async () => {
    await quiet(A, [
      'function onDone(err) { if (err) throw err; console.log("stopped"); }',
      'function stopService() { exec("systemctl stop nginx", onDone); }',
    ]);
  });
  it('fires: a same-file named handler that ignores its error argument', async () => {
    await fires(A, [
      'function onDone() { console.log("stopped"); }',
      'function stopService() { exec("systemctl stop nginx", onDone); }',
    ]);
  });
  it('fires: an options object is not a callback', async () => {
    await fires(A, ['function stopService(name) { const opts = { timeout: 5 }; exec("systemctl stop " + name, opts); }']);
  });
});
