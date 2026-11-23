/**
 * /admin/primitives renders fixtures, including a deliberately failed read.
 * It is for development and the e2e run (which sets GATETEST_E2E_FAKE_UPSTREAMS
 * on its own server); a production box sets neither, so the route is a 404.
 */
function fixturesVisible(env) {
  return env.NODE_ENV !== 'production' || env.GATETEST_E2E_FAKE_UPSTREAMS === '1';
}

module.exports = { fixturesVisible };
