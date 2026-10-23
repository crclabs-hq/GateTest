'use strict';
/**
 * Onboarding PR 3 (docs/onboarding-audit/05-synthesis.md §7): "The handler
 * moves outside the parse try."
 *
 * website/app/components/url-scan-flow-sse.ts is the one SSE reader for
 * /playground and /web. Until this PR it called the page's handler INSIDE
 * its `JSON.parse` try. Both pages throw from the handler on an `error`
 * event, so that throw was caught as a parse failure and the handler ran a
 * second time with the unparsed text — and the visitor read the raw
 * `{"error":"…"}` payload. These tests run the real file (transpiled with the
 * vendored TypeScript, so nothing depends on Node's type stripping) against a
 * real ReadableStream.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const WEB = path.join(__dirname, '..', 'website');
const FILE = path.join(WEB, 'app', 'components', 'url-scan-flow-sse.ts');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));

function loadParser() {
  const { outputText } = ts.transpileModule(fs.readFileSync(FILE, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: FILE,
  });
  const mod = new Module(FILE);
  mod.filename = FILE;
  mod._compile(outputText, FILE);
  return mod.exports;
}
const { consumeSseStream } = loadParser();

/** A Response whose body arrives in the given chunks. */
function streamOf(chunks) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

describe('consumeSseStream: the handler runs outside the parse try', () => {
  it('a handler that throws on `error` is called ONCE, with the parsed object, and the throw propagates', async () => {
    const calls = [];
    const res = streamOf([frame('start', { totalModules: 4 }), frame('error', { code: 'host-credential', error: 'x' })]);
    await assert.rejects(
      consumeSseStream(res, (event, data) => {
        calls.push([event, data]);
        if (event === 'error') throw new Error('stop: error event');
      }, new AbortController().signal),
      /stop: error event/,
    );
    assert.deepEqual(calls.map(([e]) => e), ['start', 'error'], 'the error event reached the handler exactly once');
    assert.equal(typeof calls[1][1], 'object', 'the handler got the parsed object, not the raw text');
    assert.deepEqual(calls[1][1], { code: 'host-credential', error: 'x' });
  });

  it('control: a payload that is not JSON reaches the handler as its text, once', async () => {
    const calls = [];
    await consumeSseStream(streamOf(['event: note\ndata: plain words\n\n']), (e, d) => calls.push([e, d]), new AbortController().signal);
    assert.deepEqual(calls, [['note', 'plain words']]);
  });

  it('keep-alives are ignored, CRLF lines parse, a frame split across chunks is joined, and a final data line with no blank line after it is still delivered', async () => {
    const calls = [];
    const whole = frame('module:end', { name: 'syntax' });
    await consumeSseStream(
      streamOf([': keepalive\r\n\r\n', whole.slice(0, 9), whole.slice(9), 'event: complete\r\ndata: {"ok":true}\n']),
      (e, d) => calls.push([e, d]),
      new AbortController().signal,
    );
    assert.deepEqual(calls, [['module:end', { name: 'syntax' }], ['complete', { ok: true }]]);
  });

  it('an aborted signal stops reading without calling the handler', async () => {
    const ac = new AbortController();
    ac.abort();
    const calls = [];
    await consumeSseStream(streamOf([frame('start', {})]), (e) => calls.push(e), ac.signal);
    assert.deepEqual(calls, []);
  });
});
