// GT-F.274 (KI 212):
//   1. envVars matches lowercase `npm_config_*` keys: documented non-secret npm
//      runtime config variables stay quiet by exact name, while secret/custom
//      `npm_config_*` keys (e.g. `npm_config_authtoken`, `npm_config__auth`)
//      fire when read bare and undeclared (and stay quiet when declared or
//      guarded).
//   2. `notFound()`, `redirect()`, and `permanentRedirect()` imported from
//      `next/navigation` count as exits in guard blocks and unbraced guards;
//      local / non-`next/navigation` functions, method calls, uncalled
//      references, and conditional/nested/callback calls still fire.
// Every QUIET case sits beside its FIRES twin (control pairs, Doctrine 3).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EnvVarsModule = require('../src/modules/env-vars');

async function scan(files, envExample = 'DATABASE_URL=\n') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f274-env-'));
  try {
    fs.writeFileSync(path.join(root, '.env.example'), envExample);
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    const checks = [];
    await new EnvVarsModule().run(
      { addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } },
      { projectRoot: root },
    );
    return checks;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function missing(files, envExample) {
  return (await scan(files, envExample)).filter(
    (c) => !c.p && c.n.startsWith('env-vars:missing-from-example:'),
  );
}

async function errorKeys(files, envExample) {
  return (await missing(files, envExample))
    .filter((c) => c.severity === 'error')
    .map((c) => c.key)
    .sort();
}

const js = (code, envExample) => errorKeys({ 'src/app.js': code }, envExample);
const ts = (code, envExample) => errorKeys({ 'src/page.tsx': code }, envExample);
const lines = (...l) => `${l.join('\n')}\n`;

describe('GT-F.274 control pair 1: lowercase npm_config_* keys', () => {
  it('QUIET vs FIRES: documented npm_config_* runtime vars stay quiet beside real undocumented secrets', async () => {
    const src = lines(
      'const ua = process.env.npm_config_user_agent;',
      'const reg = process.env.npm_config_registry;',
      'const lvl = process.env.npm_config_loglevel;',
      'const cache = process.env.npm_config_cache;',
      'const offline = process.env.npm_config_offline;',
      'const prefix = process.env.npm_config_prefix;',
      'use(ua, reg, lvl, cache, offline, prefix);',
      'connect(process.env.CUSTOM_API_SECRET);',
    );
    const findings = await missing({ 'src/app.js': src });
    assert.deepStrictEqual(findings.map((c) => `${c.key}:${c.severity}`), ['CUSTOM_API_SECRET:error']);
  });

  it('FIRES: bare undeclared secret/custom lowercase npm_config_* keys (dot, bracket, destructure)', async () => {
    const src = lines(
      'send(process.env.npm_config_authtoken);',
      'send(process.env.npm_config__auth);',
      'send(process.env.npm_config__authToken);',
      'send(process.env.npm_config_otp);',
      'send(process.env["npm_config_custom_secret"]);',
      'const { npm_config_registry_token } = process.env;',
      'send(npm_config_registry_token);',
    );
    assert.deepStrictEqual(await js(src), [
      'npm_config__auth',
      'npm_config__authToken',
      'npm_config_authtoken',
      'npm_config_custom_secret',
      'npm_config_otp',
      'npm_config_registry_token',
    ]);
  });

  it('QUIET twin: lowercase npm_config_* declared in .env.example produces neither missing nor unused', async () => {
    const checks = await scan(
      { 'src/app.js': 'send(process.env.npm_config_authtoken);\nsend(process.env.DATABASE_URL);\n' },
      'DATABASE_URL=\nnpm_config_authtoken=\n',
    );
    const flagged = checks.filter((c) => !c.p && (c.n.startsWith('env-vars:missing-from-example:') || c.n.startsWith('env-vars:unused-in-code:')));
    assert.deepStrictEqual(flagged, []);
  });

  it('QUIET twin: commented declaration and guarded reads of lowercase npm_config_* stay non-blocking', async () => {
    const commented = await missing(
      { 'src/app.js': 'send(process.env.npm_config_authtoken);\n' },
      'DATABASE_URL=\n# npm_config_authtoken=\n',
    );
    assert.deepStrictEqual(commented, []);

    const guarded = lines(
      'const a = process.env.npm_config_authtoken || "";',
      'const b = process.env.npm_config__auth ?? "";',
      'const { npm_config_otp = "" } = process.env;',
      'function f() {',
      '  if (!process.env.npm_config_token_a) return;',
      '  send(process.env.npm_config_token_a);',
      '}',
      'if (process.env["npm_config_token_b"]) {',
      '  send(process.env["npm_config_token_b"]);',
      '}',
      'use(a, b, npm_config_otp);',
    );
    assert.deepStrictEqual(await js(guarded), []);
  });

  it('FIRES / QUIET: alias read of npm_config_authtoken is matched (warning) while non-env lowercase props stay ignored', async () => {
    const src = lines(
      'const env = process.env;',
      'send(env.npm_config_authtoken);',
      'const s = process.env.toString();',
      'const f = process.env.foo;',
      'use(s, f);',
    );
    const findings = await missing({ 'src/app.js': src });
    assert.deepStrictEqual(findings.map((c) => `${c.key}:${c.severity}`), ['npm_config_authtoken:warning']);
  });
});

describe('GT-F.274 control pair 2: notFound() / redirect() / permanentRedirect() from next/navigation as exits', () => {
  it('QUIET: braced and unbraced notFound(), redirect(), permanentRedirect() from next/navigation guard later reads', async () => {
    const src = lines(
      'import { notFound, redirect, permanentRedirect } from "next/navigation";',
      'export async function PageA() {',
      '  if (!process.env.FEATURE_URL_A) {',
      '    notFound();',
      '  }',
      '  return fetch(process.env.FEATURE_URL_A);',
      '}',
      'export async function PageB() {',
      '  if (!process.env.FEATURE_URL_B) redirect("/login");',
      '  return fetch(process.env.FEATURE_URL_B);',
      '}',
      'export async function PageC() {',
      '  if (!process.env.FEATURE_URL_C) notFound();',
      '  return fetch(process.env.FEATURE_URL_C);',
      '}',
      'export async function PageD() {',
      '  if (!process.env.FEATURE_URL_D) {',
      '    log("missing");',
      '    permanentRedirect("/home");',
      '  }',
      '  return fetch(process.env.FEATURE_URL_D);',
      '}',
      'export async function PageE() {',
      '  if (!process.env.FEATURE_URL_E)',
      '    redirect(',
      '      "/login"',
      '    );',
      '  return fetch(process.env.FEATURE_URL_E);',
      '}',
      'export async function PageF(flag: boolean) {',
      '  if (!process.env.FEATURE_URL_F) {',
      '    if (flag) notFound();',
      '    else redirect("/login");',
      '  }',
      '  return fetch(process.env.FEATURE_URL_F);',
      '}',
      'export async function PageG() {',
      '  if (!process.env.npm_config_authtoken) notFound();',
      '  return fetch(process.env.npm_config_authtoken);',
      '}',
    );
    assert.deepStrictEqual(await ts(src), []);
  });

  it('QUIET: aliased, inline-type, namespace, CJS require, and far-checked bound reads with next/navigation exits', async () => {
    const esmAlias = lines(
      'import { type RedirectType, notFound as nf, redirect as go } from "next/navigation";',
      'const pad = () => {};',
      'export function f(t?: RedirectType) {',
      '  const url = process.env.BOUND_NEXT_URL;',
      '  pad(); pad(); pad(); pad(); pad(); pad();',
      '  if (!url) nf();',
      '  fetch(url);',
      '  if (!process.env.ALIAS_NEXT_URL) go("/login", t);',
      '  fetch(process.env.ALIAS_NEXT_URL);',
      '}',
    );
    assert.deepStrictEqual(await ts(esmAlias), []);

    const nsImport = lines(
      'import * as nav from "next/navigation";',
      'export function f() {',
      '  if (!process.env.NS_NEXT_A) nav.notFound();',
      '  fetch(process.env.NS_NEXT_A);',
      '  if (!process.env.NS_NEXT_B) { nav.redirect("/x"); }',
      '  fetch(process.env.NS_NEXT_B);',
      '}',
    );
    assert.deepStrictEqual(await ts(nsImport), []);

    const cjs = lines(
      'const { notFound: nf, redirect } = require("next/navigation");',
      'function f() {',
      '  if (!process.env.CJS_NEXT_A) nf();',
      '  fetch(process.env.CJS_NEXT_A);',
      '  if (!process.env.CJS_NEXT_B) { redirect("/x"); }',
      '  fetch(process.env.CJS_NEXT_B);',
      '}',
    );
    assert.deepStrictEqual(await js(cjs), []);
  });

  it('FIRES: unguarded read and non-exiting branch still fire', async () => {
    const src = lines(
      'import { notFound, redirect } from "next/navigation";',
      'export function bare() {',
      '  return fetch(process.env.FEATURE_URL_BARE);',
      '}',
      'export function nonExit() {',
      '  if (!process.env.FEATURE_URL_LOG) { log("missing"); }',
      '  return fetch(process.env.FEATURE_URL_LOG);',
      '}',
      'export function wrongMethod(res: { redirect: (u: string) => void }) {',
      '  if (!process.env.FEATURE_URL_METHOD) { res.redirect("/login"); }',
      '  return fetch(process.env.FEATURE_URL_METHOD);',
      '}',
      'export function uncalled() {',
      '  if (!process.env.FEATURE_URL_UNCALLED) notFound;',
      '  return fetch(process.env.FEATURE_URL_UNCALLED);',
      '}',
    );
    assert.deepStrictEqual(await ts(src), [
      'FEATURE_URL_BARE',
      'FEATURE_URL_LOG',
      'FEATURE_URL_METHOD',
      'FEATURE_URL_UNCALLED',
    ]);
  });

  it('FIRES: local, non-next/navigation, type-only, commented, or wrong-alias notFound()/redirect() do not exit', async () => {
    const local = lines(
      'function notFound() { log("404"); }',
      'function redirect(u) { log(u); }',
      'function f() {',
      '  if (!process.env.LOCAL_NF) { notFound(); }',
      '  fetch(process.env.LOCAL_NF);',
      '  if (!process.env.LOCAL_RD) redirect("/login");',
      '  fetch(process.env.LOCAL_RD);',
      '}',
    );
    assert.deepStrictEqual(await js(local), ['LOCAL_NF', 'LOCAL_RD']);

    const otherPkg = lines(
      'import { redirect } from "@remix-run/node";',
      'export function loader() {',
      '  if (!process.env.REMIX_URL) { redirect("/login"); }',
      '  return fetch(process.env.REMIX_URL);',
      '}',
    );
    assert.deepStrictEqual(await ts(otherPkg), ['REMIX_URL']);

    const commented = lines(
      '// import { notFound, redirect } from "next/navigation";',
      'export function f() {',
      '  if (!process.env.COMMENTED_URL) { notFound(); }',
      '  return fetch(process.env.COMMENTED_URL);',
      '}',
    );
    assert.deepStrictEqual(await ts(commented), ['COMMENTED_URL']);

    const typeOnly = lines(
      'import type { notFound } from "next/navigation";',
      'export function f() {',
      '  if (!process.env.TYPE_ONLY_URL) { notFound(); }',
      '  return fetch(process.env.TYPE_ONLY_URL);',
      '}',
    );
    assert.deepStrictEqual(await ts(typeOnly), ['TYPE_ONLY_URL']);

    const wrongAlias = lines(
      'import { notFound as nf } from "next/navigation";',
      'function notFound() {}',
      'export function f() {',
      '  if (!process.env.WRONG_ALIAS_URL) notFound();',
      '  return fetch(process.env.WRONG_ALIAS_URL);',
      '}',
    );
    assert.deepStrictEqual(await ts(wrongAlias), ['WRONG_ALIAS_URL']);
  });

  it('FIRES: nested, short-circuited, callback, ternary, or unbraced-enclosing next/navigation calls do not exit', async () => {
    const src = lines(
      'import { notFound, redirect } from "next/navigation";',
      'export function f(dev: boolean) {',
      '  if (!process.env.NESTED_NF) { if (dev) notFound(); }',
      '  fetch(process.env.NESTED_NF);',
      '  if (!process.env.SHORT_RD) { dev && redirect("/login"); }',
      '  fetch(process.env.SHORT_RD);',
      '  if (!process.env.CB_NF) { setTimeout(() => notFound(), 10); }',
      '  fetch(process.env.CB_NF);',
      '  if (!process.env.TERN_RD) { dev ? log() : redirect("/login"); }',
      '  fetch(process.env.TERN_RD);',
      '  if (dev) if (!process.env.UNBRACED_NF) notFound();',
      '  fetch(process.env.UNBRACED_NF);',
      '}',
    );
    assert.deepStrictEqual(await ts(src), [
      'CB_NF',
      'NESTED_NF',
      'SHORT_RD',
      'TERN_RD',
      'UNBRACED_NF',
    ]);
  });
});
