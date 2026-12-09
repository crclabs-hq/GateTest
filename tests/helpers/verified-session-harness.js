'use strict';
/**
 * Shared harness for tests/verified-email-identity.test.js and
 * tests/heavy/verified-email-identity-pg.test.js: the REAL customer-session
 * and verified-account modules, a cookie jar, a Response fake, and a store
 * fake that records every statement, so a test can assert "zero statements
 * touched A's rows" for a session whose address is not verified.
 */

const { loadTsRoute } = require('./load-ts-route');

const SECRET = 'verified-identity-test-secret-0123456789';
const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

class FakeResponse {
  constructor(body, status = 200, headers = {}) {
    this.body = body;
    this.status = status;
    this.headers = new Headers(headers);
    this.cookies = { set: () => {} };
  }
  static json(body, init = {}) { return new FakeResponse(body, init.status || 200, init.headers); }
  static redirect(url, status = 307) { return new FakeResponse(null, typeof status === 'number' ? status : 307, { location: String(url) }); }
}

/** The real session module (signs and verifies for real). */
function customerSession() { return loadTsRoute('app/lib/customer-session.ts'); }

/**
 * Cookie jar. `cookies()` answers the way next/headers does; `deleted` lists
 * the names a handler cleared.
 */
function jar(values = {}) {
  const deleted = [];
  const store = {
    get: (name) => (values[name] === undefined ? undefined : { value: values[name] }),
    delete: (name) => { deleted.push(name); },
  };
  return { cookies: async () => store, deleted, values };
}

/**
 * The three kinds of session a test mints for one address:
 *   verified   : ev true (a provider vouched for the address)
 *   unverified : ev false at the mint (signCustomerSession's default)
 *   legacy     : a payload with no `ev` at all (sessions signed before the flag existed)
 */
function mint(cs, kind, email, { login = 'someone', token = 'gho_token' } = {}) {
  if (kind === 'verified') return cs.signCustomerSession(login, email, SECRET, token, true);
  if (kind === 'unverified') return cs.signCustomerSession(login, email, SECRET, token, false);
  if (kind === 'legacy') return cs.signCustomerSession(login, email, SECRET, token);
  throw new Error(`unknown session kind ${kind}`);
}

/**
 * Every import id a route or lib may write for the session modules, bound to
 * the real ones, plus Next's `cookies` and `NextResponse` fakes.
 */
function sessionMocks(cs, cookieJar) {
  const va = loadTsRoute('app/lib/verified-account.ts', {
    'next/headers': { cookies: cookieJar.cookies },
    'next/server': { NextResponse: FakeResponse },
    './customer-session': cs,
  });
  const mocks = { 'next/headers': { cookies: cookieJar.cookies }, 'next/server': { NextResponse: FakeResponse, NextRequest: class {} } };
  for (const prefix of ['@/app/lib/', '../../lib/', '../../../lib/', '../../../../lib/', './']) {
    mocks[`${prefix}customer-session`] = cs;
    mocks[`${prefix}verified-account`] = va;
  }
  return { mocks, va };
}

/** A tagged-template sql that records every statement and answers `answer(text, values)`. */
function recordingSql(answer = () => []) {
  const calls = [];
  const sql = (strings, ...values) => {
    const text = Array.isArray(strings) ? strings.join('?') : String(strings);
    calls.push({ text, values });
    return Promise.resolve(answer(text, values));
  };
  sql.transaction = async (queriesOrFn) => {
    const queries = typeof queriesOrFn === 'function' ? queriesOrFn(sql) : queriesOrFn;
    return Promise.all(queries);
  };
  sql.calls = calls;
  return sql;
}

/** True when any recorded statement binds `email` (any case) as a value. */
function touched(sql, email) {
  const want = email.toLowerCase();
  return sql.calls.some((c) => c.values.some((v) => typeof v === 'string' && v.toLowerCase().includes(want)));
}

/** A request-like object: cookies, headers, body, url. */
function request({ cookieName = 'gatetest_customer', cookie, url = 'https://site.test/x', body, headers = {} } = {}) {
  return {
    url,
    nextUrl: new URL(url),
    headers: new Headers(headers),
    cookies: { get: (n) => (n === cookieName && cookie ? { value: cookie } : undefined) },
    json: async () => { if (body === undefined) throw new Error('no body'); return body; },
  };
}

module.exports = { SECRET, ALICE, BOB, FakeResponse, customerSession, jar, mint, sessionMocks, recordingSql, touched, request, loadTsRoute };
