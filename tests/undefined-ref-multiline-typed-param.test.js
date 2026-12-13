// undefinedRef — a typed parameter in a multi-line TypeScript signature declares
// its name. Issue #25431 (Merjax full-suite run, 2026-11-21): `jobFailed` in
// `async function runPostEntry(\n exec: HostedExec, ..., \n jobFailed: boolean,
// \n ...): Promise<HostedStepResult> {` was reported as "used but not declared"
// at its first use in an object-literal value, `{ status: jobFailed ? ... }`.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const UndefinedRef = require('../src/modules/undefined-ref');

async function findings(body, name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-undef-typed-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', name), body);
    const r = { checks: [], addCheck(n, p, m) { this.checks.push({ name: n, passed: p, ...(m || {}) }); }, addInfo() {} };
    await new UndefinedRef().run(r, { projectRoot: root });
    return r.checks.filter((c) => !c.passed).map((c) => c.message || c.name);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// The exact shape from Merjax src/lib/hosted-action-run.ts:1127-1184.
const SHAPE = [
  'import { evaluateIf } from "./if";',
  'import type { HostedExec, HostedRuntime, HostedStepResult, PostEntry } from "./types";',
  '',
  'async function runPostEntry(',
  '  exec: HostedExec, checkoutDir: string, e: PostEntry,',
  '  jobFailed: boolean,',
  '  budgetMs: number, rt: HostedRuntime',
  '): Promise<HostedStepResult> {',
  '  const started = Date.now();',
  '  const ev = evaluateIf(e.postIf, { job: { status: jobFailed ? "failure" : "success" } });',
  '  return { ok: ev, started, exec, checkoutDir, budgetMs, rt };',
  '}',
  '',
  'type PostContext = {',
  '  jobFailed: boolean;',
  '};',
  'export { runPostEntry };',
  'export type { PostContext };',
  '',
].join('\n');

describe('undefinedRef — typed parameters of a multi-line signature (#25431)', () => {
  it('a typed parameter on its own line of a multi-line signature is declared', async () => {
    const f = await findings(SHAPE, 'hosted-action-run.ts');
    assert.deepStrictEqual(f.filter((m) => /jobFailed/.test(m)), [], `reported: ${JSON.stringify(f)}`);
  });
  it('the same signature in a .js file (no type annotations) is declared', async () => {
    const js = SHAPE.replace(/: [A-Za-z<>]+(?=[,)\n])/g, '').replace(/^import type.*$/m, '').replace(/^type[\s\S]*?\};$/m, '').replace(/^export type.*$/m, '');
    const f = await findings(js, 'hosted-action-run.js');
    assert.deepStrictEqual(f.filter((m) => /jobFailed/.test(m)), [], `reported: ${JSON.stringify(f)}`);
  });
  it('NEGATIVE CONTROL: a genuinely undeclared name in the same object-literal shape is still reported', async () => {
    const f = await findings(SHAPE + 'const boot = { status: reallyUndeclaredThing, runPostEntry };\n', 'hosted-action-run.ts');
    assert.ok(f.some((m) => /reallyUndeclaredThing/.test(m)), `expected a finding, got: ${JSON.stringify(f)}`);
  });
});
