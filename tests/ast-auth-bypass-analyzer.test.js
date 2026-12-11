'use strict';

// Covers analyzeAuthBypassAst. For localGuardProtects only the export is checked:
// its refusal-key behaviour lives in src/core/ast-local-guard.js, which was not
// available when these tests were written, so that behaviour is NOT covered here.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { analyzeAuthBypassAst, localGuardProtects } = require('../src/core/ast-auth-bypass');

const analyze = (lines, options, filePath = 'src/routes.js') =>
  analyzeAuthBypassAst(filePath, lines.join('\n'), options);

describe('ast-auth-bypass exports', () => {
  it('exposes the analyzer and the local-guard check', () => {
    assert.equal(typeof analyzeAuthBypassAst, 'function');
    assert.equal(typeof localGuardProtects, 'function');
  });

  it('returns the empty result for content with no candidate keywords', () => {
    assert.deepEqual(analyze(['const total = 1 + 2;']), {
      ok: false,
      shadowing: [],
      paramIdentity: [],
      supplementalExpressRoutes: [],
      supplementalNextExports: [],
    });
  });
});

describe('session identity shadowing', () => {
  it('flags an aliased session identity overwritten by a route param', () => {
    const result = analyze([
      'function handler(req, res) {',
      '  let { userId: uid } = req.session;',
      '  uid = req.params.userId;',
      '}',
    ]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.shadowing, [{ name: 'uid', sessionLine: 2, overrideLine: 3 }]);
  });

  it('flags a req.user read overwritten from the request body', () => {
    const result = analyze([
      'function handler(req) {',
      '  let id = req.user.id;',
      '  id = req.body.id;',
      '}',
    ]);
    assert.deepEqual(result.shadowing, [{ name: 'id', sessionLine: 2, overrideLine: 3 }]);
  });

  it('flags a destructured client value that shadows a session binding in a block', () => {
    const result = analyze([
      'function handler(req) {',
      '  const { userId } = req.session;',
      '  if (req.query.userId) {',
      '    const { userId } = req.query;',
      '  }',
      '}',
    ]);
    assert.deepEqual(result.shadowing, [{ name: 'userId', sessionLine: 2, overrideLine: 4 }]);
  });

  it('does not link a session read to an assignment in a sibling function', () => {
    const result = analyze([
      'function a(req) {',
      '  const uid = req.session.userId;',
      '}',
      'function b(req) {',
      '  let uid;',
      '  uid = req.params.userId;',
      '}',
    ]);
    assert.deepEqual(result.shadowing, []);
  });

  it('does not flag a client read made before any session read', () => {
    const result = analyze([
      'function handler(req) {',
      '  let uid;',
      '  uid = req.params.userId;',
      '}',
    ]);
    assert.deepEqual(result.shadowing, []);
  });
});

describe('supplemental Express routes', () => {
  it('resolves a route path held in a constant', () => {
    const result = analyze([
      "const ADMIN_PATH = '/api/admin/delete';",
      'router.delete(ADMIN_PATH, handler);',
    ]);
    assert.equal(result.supplementalExpressRoutes.length, 1);
    const [route] = result.supplementalExpressRoutes;
    assert.equal(route.receiver, 'router');
    assert.equal(route.method, 'delete');
    assert.equal(route.route, '/api/admin/delete');
    assert.equal(route.line, 2);
    assert.match(route.callText, /router\.delete\(ADMIN_PATH, handler\)/);
  });

  it('does not repeat a route whose path is an inline literal', () => {
    const result = analyze(["router.delete('/api/admin/delete', handler);"]);
    assert.deepEqual(result.supplementalExpressRoutes, []);
  });

  it('reports every method on a chained .route() call', () => {
    const result = analyze(["router.route('/items').post(create).delete(remove);"]);
    const found = result.supplementalExpressRoutes
      .map((r) => `${r.receiver} ${r.method} ${r.route}`)
      .sort();
    assert.deepEqual(found, ['router delete /items', 'router post /items']);
  });

  it('ignores receivers that are not routers', () => {
    const result = analyze([
      "const KEY = '/tmp/key';",
      'cache.delete(KEY, done);',
      'module.exports = router;',
    ]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.supplementalExpressRoutes, []);
  });
});

describe('supplemental Next.js exports', () => {
  const source = [
    'async function handlePost(request) { return new Response(); }',
    'export const POST = handlePost;',
  ];

  it('finds an aliased handler in a route file', () => {
    const result = analyze(source, { isNextRouteFile: true }, 'app/api/items/route.js');
    assert.ok(result.supplementalNextExports.length > 0);
  });

  it('skips export collection when the file is not a route file', () => {
    const result = analyze(source);
    assert.equal(result.ok, true);
    assert.deepEqual(result.supplementalNextExports, []);
  });
});
