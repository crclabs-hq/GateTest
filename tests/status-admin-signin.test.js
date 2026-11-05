"use strict";

// /api/status reports admin sign-in configuration as booleans only.
// Control pair: allowlist set -> emails:true; unset -> emails:false + the
// password-only note. The serialized body never carries the address.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const LIB = path.join(__dirname, "..", "website", "app", "lib");
const ts = require(path.join(__dirname, "..", "website", "node_modules", "typescript", "lib", "typescript.js"));

function loadTs(file, mocks = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: file,
  });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = m.require.bind(m);
  m.require = (id) => (Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : realRequire(id));
  m._compile(outputText, file);
  return m.exports;
}

const allowlist = loadTs(path.join(LIB, "admin-allowlist.ts"));
const { adminSigninPosture } = loadTs(path.join(LIB, "admin-signin-posture.ts"), { "./admin-allowlist": allowlist });
const ADDRESS = "craig.private@example.test";
const PASSWORD = "hunter2-very-secret";

describe("adminSigninPosture", () => {
  test("emails set: emails true, address and password absent from JSON", () => {
    const p = adminSigninPosture({ GATETEST_ADMIN_EMAILS: ADDRESS, GATETEST_ADMIN_PASSWORD: PASSWORD });
    assert.equal(p.emails, true);
    assert.equal(p.usernames, false);
    assert.equal(p.password, true);
    const json = JSON.stringify(p);
    assert.ok(!json.includes(ADDRESS));
    assert.ok(!json.includes("craig.private"));
    assert.ok(!json.includes(PASSWORD));
    assert.ok(!/password opens/.test(p.note));
  });

  test("nothing set: emails false and the note says only the password opens /admin", () => {
    const p = adminSigninPosture({ GATETEST_ADMIN_PASSWORD: PASSWORD });
    assert.equal(p.emails, false);
    assert.equal(p.usernames, false);
    assert.match(p.note, /only the admin password opens \/admin/);
    assert.ok(!JSON.stringify(p).includes(PASSWORD));
  });

  test("usernames only: usernames true, no password-only note", () => {
    const p = adminSigninPosture({ GATETEST_ADMIN_USERNAMES: "octocat" });
    assert.equal(p.usernames, true);
    assert.equal(p.emails, false);
    assert.ok(!JSON.stringify(p).includes("octocat"));
    assert.ok(!/only the admin password/.test(p.note));
  });

  test("an address in USERNAMES counts as an email (the parser's rule), a junk entry does not", () => {
    assert.equal(adminSigninPosture({ GATETEST_ADMIN_USERNAMES: ADDRESS }).emails, true);
    assert.equal(adminSigninPosture({ GATETEST_ADMIN_EMAILS: "not-an-address" }).emails, false);
  });

  test("nothing at all: says nothing opens /admin", () => {
    assert.match(adminSigninPosture({}).note, /nothing opens \/admin/);
  });
});

describe("route wiring", () => {
  test("the status route carries adminAllowlist from the posture function", () => {
    const route = fs.readFileSync(path.join(__dirname, "..", "website/app/api/status/route.ts"), "utf8");
    assert.match(route, /adminAllowlist: adminSigninPosture\(process\.env\)/);
  });
});
