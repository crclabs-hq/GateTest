'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { localGuardProtects } = require('../src/core/ast-local-guard');

const FILE = 'app/api/things/route.js';

const OWNER = `
async function owner() {
  const a = await sessionAccount();
  if (a.state === "verified") return { account: a };
  return { account: null, refusal: json({ error: "no" }, 401) };
}
`;

const route = (helper, body, method = 'GET') => `${helper}
export async function ${method}(request) {
  ${body}
  return json({ ok: true });
}
`;

const protects = (source, method = 'GET') => localGuardProtects(FILE, source, method);

describe('localGuardProtects: refusal keys of a returned object', () => {
  const accepted = {
    '"refusal" in result': 'const who = await owner(); if ("refusal" in who) return who.refusal;',
    'member test on the refusal key': 'const who = await owner(); if (who.refusal) return who.refusal;',
    'destructured refusal key': 'const { refusal } = await owner(); if (refusal) return refusal;',
    'renamed destructured refusal key': 'const { refusal: denied } = await owner(); if (denied) return denied;',
  };

  for (const [label, body] of Object.entries(accepted)) {
    it(`accepts ${label}`, () => {
      assert.equal(protects(route(OWNER, body)), true);
    });
  }

  const rejected = {
    'member test on a success key': 'const who = await owner(); if (who.account) return who.account;',
    'destructured success key': 'const { account } = await owner(); if (account) return account;',
    'negated "in" test': 'const who = await owner(); if (!("refusal" in who)) return who.account;',
    'truthiness of the whole result': 'const who = await owner(); if (who) return who;',
    'falsiness of the whole result': 'const who = await owner(); if (!who) return who;',
    'negated refusal key': 'const who = await owner(); if (!who.refusal) return who.account;',
    'a dropped result': 'await owner();',
    'a bound result that is never checked': 'const who = await owner();',
    'a check that does not exit': 'const who = await owner(); if (who.refusal) { log(who.refusal); }',
    'work between the call and the check': 'const who = await owner(); await doWork(); if (who.refusal) return who.refusal;',
  };

  for (const [label, body] of Object.entries(rejected)) {
    it(`rejects ${label}`, () => {
      assert.equal(protects(route(OWNER, body)), false);
    });
  }
});

describe('localGuardProtects: other guard shapes', () => {
  it('accepts instanceof Response for a directly returned refusal', () => {
    const helper = `
      const check = async () => {
        const s = await getSession();
        if (!s) return new Response(null, { status: 403 });
        return s;
      };
    `;
    const body = 'const who = await check(); if (who instanceof Response) return who;';
    assert.equal(protects(route(helper, body)), true);
  });

  it('accepts a throwing guard called as a bare statement', () => {
    const helper = `
      async function requireOwner() {
        const s = await getSession();
        if (!s) throw new Response("no", { status: 401 });
        return s;
      }
    `;
    assert.equal(protects(route(helper, 'await requireOwner();')), true);
  });

  it('accepts an exported const arrow handler', () => {
    const source = `${OWNER}
      export const POST = async () => {
        const who = await owner();
        if (who.refusal) return who.refusal;
        return json({ ok: true });
      };
    `;
    assert.equal(protects(source, 'POST'), true);
  });

  it('rejects a helper that never refuses', () => {
    const helper = 'async function owner() { const a = await sessionAccount(); return { refusal: a }; }';
    const body = 'const who = await owner(); if (who.refusal) return who.refusal;';
    assert.equal(protects(route(helper, body)), false);
  });

  it('rejects a helper that refuses without calling an auth primitive', () => {
    const helper = 'async function owner() { const a = await loadThing(); return { refusal: json(a, 401) }; }';
    const body = 'const who = await owner(); if (who.refusal) return who.refusal;';
    assert.equal(protects(route(helper, body)), false);
  });
});

describe('localGuardProtects: handler lookup', () => {
  const gated = 'const who = await owner(); if (who.refusal) return who.refusal;';

  it('rejects a name that is not an HTTP method', () => {
    assert.equal(protects(route(OWNER, gated, 'handler'), 'handler'), false);
  });

  it('rejects a method the file does not export', () => {
    assert.equal(protects(route(OWNER, gated), 'DELETE'), false);
  });
});
