const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const KotlinModule = require('../src/modules/kotlin');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

describe('KotlinModule — baseline shape', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-kotlin-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('exposes the expected BaseModule shape', () => {
    const mod = new KotlinModule();
    assert.strictEqual(typeof mod.name, 'string');
    assert.ok(mod.name.length > 0);
    assert.strictEqual(typeof mod.description, 'string');
    assert.ok(mod.description.length > 0);
    assert.strictEqual(typeof mod.run, 'function');
  });

  it('runs without throwing on an empty project root', async () => {
    const mod = new KotlinModule();
    const result = makeResult();
    await assert.doesNotReject(mod.run(result, { projectRoot: tmp }));
  });
});

// ktor @f92fad04 — ktor-client-webrtc/android/.../MediaDevices.kt:86 and
// ktor-network/.../DatagramSendChannelBase.kt:30: `TODO("<message stating the
// limitation>")` used deliberately as the throw for an option a platform does
// not offer. Corpus: ktor 7 -> 2 blocking.
describe('KotlinModule — TODO("… not supported …") states a limitation, a bare TODO() is a stub', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-kotlin-todo-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  async function errorLines(source) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'Media.kt'), source);
    const result = makeResult();
    await new KotlinModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && c.severity === 'error' && /kotlin:todo-call/.test(c.name)).map((c) => c.line);
  }
  const call = (expr) => `class A {\n    override fun f(): Int {\n        ${expr}\n    }\n}\n`;

  it('the ktor MediaDevices.kt lines are quiet', async () => {
    assert.deepStrictEqual(await errorLines(call('TODO("Latency is not supported yet for Android. You can provide custom MediaTrackFactory")')), []);
    assert.deepStrictEqual(await errorLines(call('TODO("Channel count is not supported yet for Android. You can provide custom MediaTrackFactory")')), []);
  });

  it('the ktor DatagramSendChannelBase.kt line is quiet', async () => {
    assert.deepStrictEqual(await errorLines('class D {\n    val onSend get() = TODO("[DatagramSendChannel] doesn\'t support [onSend] select clause")\n}\n'), []);
  });

  it('"unsupported" in the message is quiet', async () => {
    assert.deepStrictEqual(await errorLines(call('TODO("unsupported codec")')), []);
  });

  it('CONTROL: a bare TODO() in a non-stub function still fires', async () => {
    assert.deepStrictEqual(await errorLines(call('TODO()')), [3]);
  });

  it('CONTROL: the IDE placeholder TODO("Not yet implemented") still fires', async () => {
    assert.deepStrictEqual(await errorLines(call('TODO("Not yet implemented")')), [3]);
  });

  it('CONTROL: a plan-to-do message still fires', async () => {
    assert.deepStrictEqual(await errorLines(call('TODO("implement the codec negotiation later")')), [3]);
  });

  it('CONTROL: "not YET supported" (a promise, not a statement) still fires', async () => {
    assert.deepStrictEqual(await errorLines(call('TODO("codec negotiation is not yet supported")')), [3]);
  });

  it('CONTROL: a bare TODO() beside a quiet one is still reported on its own line', async () => {
    const src = 'class A {\n    fun a(): Int = TODO("flip is not supported")\n    fun b(): Int = TODO()\n}\n';
    assert.deepStrictEqual(await errorLines(src), [3]);
  });
});
