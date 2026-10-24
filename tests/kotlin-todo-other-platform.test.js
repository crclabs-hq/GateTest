'use strict';
/**
 * kotlin:todo-call — the `actual` implementation of an expect declaration,
 * on a target that does not have the feature, saying so.
 *
 * ktor ktor-server/ktor-server-plugins/ktor-server-sessions/web/src/io/ktor/
 * server/sessions/SessionDeferral.web.kt:9-12 (verdict #48, 2026-10-24):
 *
 *     internal actual fun isDeferredSessionsEnabled(): Boolean = false
 *     internal actual fun createDeferredSession(...): StatefulSession =
 *         TODO("Deferred session retrieval is currently only available for JVM")
 *
 * Proven only when the message names a platform the file's source set does
 * NOT cover, and the TODO is the body of an `actual` declaration. The
 * positive controls share the wording and miss one of the three.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const KotlinModule = require('../src/modules/kotlin');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

const KTOR = [
  'package io.ktor.server.sessions',
  '',
  'internal actual fun isDeferredSessionsEnabled(): Boolean = false',
  '',
  'internal actual fun createDeferredSession(call: ApplicationCall, providers: List<SessionProvider<*>>): StatefulSession =',
  '    TODO("Deferred session retrieval is currently only available for JVM")',
  '',
].join('\n');

describe('kotlin:todo-call — an actual stub for a platform the source set excludes', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-kotlin-platform-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  /** One fresh project per call, so a test's second file never sees its first. */
  async function errorLines(rel, source) {
    const root = fs.mkdtempSync(path.join(tmp, 'p-'));
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), source);
    const result = makeResult();
    await new KotlinModule().run(result, { projectRoot: root });
    return result.checks.filter((c) => !c.passed && c.severity === 'error' && /kotlin:todo-call/.test(c.name)).map((c) => c.line);
  }
  const WEB = 'ktor-server-sessions/web/src/io/ktor/server/sessions/SessionDeferral.web.kt';

  it('silent: the ktor SessionDeferral.web.kt stub (web source set, "only available for JVM")', async () => {
    assert.deepStrictEqual(await errorLines(WEB, KTOR), []);
  });

  it('silent: the Gradle layout (src/jsMain/kotlin) and a negated set (nonJvm) say the same', async () => {
    assert.deepStrictEqual(await errorLines('m/src/jsMain/kotlin/a/S.kt', KTOR), []);
    assert.deepStrictEqual(await errorLines('m/nonJvm/src/a/S.kt', KTOR), []);
  });

  it('POSITIVE CONTROL: the same stub in the JVM source set it names is a contradiction — fires', async () => {
    assert.deepStrictEqual(await errorLines('ktor-server-sessions/jvm/src/a/S.kt', KTOR), [6]);
    assert.deepStrictEqual(await errorLines('m/jvmAndPosix/src/a/S.kt', KTOR), [6]);
  });

  it('POSITIVE CONTROL: common code (every platform) fires', async () => {
    assert.deepStrictEqual(await errorLines('m/common/src/a/S.kt', KTOR), [6]);
    assert.deepStrictEqual(await errorLines('m/src/commonMain/kotlin/a/S.kt', KTOR), [6]);
  });

  it('POSITIVE CONTROL: a file whose source set cannot be read fires', async () => {
    assert.deepStrictEqual(await errorLines('src/S.kt', KTOR), [6]);
    assert.deepStrictEqual(await errorLines('lib/weird/src/a/S.kt', KTOR), [6]);
  });

  it('POSITIVE CONTROL: not an `actual` declaration — ordinary code with the same message fires', async () => {
    const src = 'internal fun createDeferredSession(): StatefulSession =\n    TODO("Deferred session retrieval is currently only available for JVM")\n';
    assert.deepStrictEqual(await errorLines(WEB, src), [2]);
  });

  it('POSITIVE CONTROL: "only available for" something that is not a platform fires', async () => {
    const src = 'internal actual fun upgrade(): Plan =\n    TODO("Upgrades are only available for premium users")\n';
    assert.deepStrictEqual(await errorLines(WEB, src), [2]);
  });

  it('POSITIVE CONTROL: an actual stub with a placeholder message fires', async () => {
    assert.deepStrictEqual(await errorLines(WEB, 'internal actual fun f(): Int =\n    TODO("Not yet implemented")\n'), [2]);
    assert.deepStrictEqual(await errorLines(WEB, 'internal actual fun f(): Int = TODO()\n'), [1]);
  });

  it('POSITIVE CONTROL (review of #6980): a message that admits the stub is unfinished', async () => {
    for (const msg of ['Feature X only available for JVM for now, implement for JS later', 'only available for JVM, JS not yet', 'only supported on JVM (TODO: js)']) {
      assert.deepStrictEqual(await errorLines('lib/src/jsMain/kotlin/A.kt', `package a\nactual fun create(): Int = TODO("${msg}")\n`), [2], msg);
    }
  });

  it('POSITIVE CONTROL: a plain declaration between the actual one and the TODO breaks the proof', async () => {
    const src = 'internal actual fun a(): Int = 1\ninternal fun b(): Int =\n    TODO("only available for JVM")\n';
    assert.deepStrictEqual(await errorLines(WEB, src), [3]);
  });
});
