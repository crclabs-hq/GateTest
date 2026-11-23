'use strict';

// Control pairs for src/core/body-identity-rules.js (CWE-639). The firing half
// is the shape Nyilo's checkout shipped (paraphrased; fixed there in #10151);
// the quiet half is the session-bound fix and the routes where a typed
// identity is the input (login, sign-up, password reset).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { scanBodyIdentity } = require('../src/core/body-identity-rules');

const rules = (src, p = 'app/api/checkout/route.ts') => scanBodyIdentity(p, src).map((f) => f.rule);
const FIRES = ['body-identity-lookup'];

describe('body-identity-lookup: fires', () => {
  it('the Nyilo checkout: body email picks the Stripe customer, a session acts as them', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const { email } = await req.json();',
      '  const found = await stripe.customers.list({ email, limit: 1 });',
      '  const customer = found.data[0];',
      "  const session = await stripe.checkout.sessions.create({ customer: customer.id, mode: 'payment' });",
      '  return Response.json({ url: session.url });',
      '}',
    ].join('\n')), FIRES);
  });
  it('a prisma findUnique by body email that returns the user data', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const body = await req.json();',
      '  const user = await prisma.user.findUnique({ where: { email: body.email } });',
      '  return Response.json(user);',
      '}',
    ].join('\n'), 'app/api/account/route.ts'), FIRES);
  });
  it('authenticated but unbound: a body customerId retrieved, the session only gates "logged in"', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const session = await getServerSession();',
      '  if (!session) return new Response(null, { status: 401 });',
      '  const { customerId } = await req.json();',
      '  const c = await stripe.customers.retrieve(customerId);',
      '  return Response.json(c);',
      '}',
    ].join('\n')), FIRES);
  });
  it('express: req.body.userId in a findFirst, result returned', () => {
    assert.deepEqual(rules([
      "app.post('/api/portal', async (req, res) => {",
      '  const customer = await prisma.customer.findFirst({ where: { userId: req.body.userId } });',
      '  res.json({ customer });',
      '});',
    ].join('\n'), 'src/server.js'), FIRES);
  });
  it('authenticated-but-unbound with a findFirst fires', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const session = await getServerSession();',
      '  if (!session) return new Response(null, { status: 401 });',
      '  const { email } = await req.json();',
      '  const customer = await prisma.customer.findFirst({ where: { email } });',
      '  return Response.json(customer);',
      '}',
    ].join('\n')), FIRES);
  });
});

describe('body-identity-lookup: quiet', () => {
  it('the identity comes from the session', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const session = await getServerSession();',
      '  const email = session.user.email;',
      '  const found = await stripe.customers.list({ email, limit: 1 });',
      '  return Response.json(found.data[0]);',
      '}',
    ].join('\n')), []);
  });
  it('body email, then an ownership check against the session', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const session = await getServerSession();',
      '  const { email } = await req.json();',
      '  const customer = await prisma.customer.findFirst({ where: { email } });',
      '  if (customer.email !== session.user.email) return new Response(null, { status: 403 });',
      '  return Response.json(customer);',
      '}',
    ].join('\n')), []);
  });
  it('the session id is part of the lookup', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const { userId } = auth();',
      '  const { email } = await req.json();',
      '  const c = await prisma.customer.findFirst({ where: { email, ownerId: userId } });',
      '  return Response.json(c);',
      '}',
    ].join('\n')), []);
  });
  it('a login route: the body email is the authentication', () => {
    const src = [
      'export async function POST(req: Request) {',
      '  const { email, password } = await req.json();',
      '  const user = await prisma.user.findUnique({ where: { email } });',
      '  if (!user || !(await bcrypt.compare(password, user.hash))) return new Response(null, { status: 401 });',
      '  return Response.json({ ok: true });',
      '}',
    ].join('\n');
    assert.deepEqual(rules(src, 'app/api/auth/login/route.ts'), []);
    assert.deepEqual(rules(src, 'app/api/session/route.ts'), []); // the password check itself
  });
  it('a sign-up route that creates by body email', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const { email } = await req.json();',
      '  const existing = await prisma.user.findUnique({ where: { email } });',
      '  if (existing) return Response.json({ error: "taken" }, { status: 409 });',
      '  return Response.json(await prisma.user.create({ data: { email } }));',
      '}',
    ].join('\n'), 'app/api/signup/route.ts'), []);
  });
  it('a password-reset request that only sends mail', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const { email } = await req.json();',
      '  const user = await prisma.user.findUnique({ where: { email } });',
      '  if (user) await sendResetEmail(user.email, makeToken(user.id));',
      '  return new Response(null, { status: 204 });',
      '}',
    ].join('\n'), 'app/api/request/route.ts'), []);
  });
  it('a non-handler file and a suppressed line stay quiet', () => {
    assert.deepEqual(rules('async function f(email) { const u = await prisma.user.findUnique({ where: { email } }); return u; }'), []);
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const { email } = await req.json();',
      '  // idor-ok: public lookup, reviewed',
      '  const u = await prisma.user.findUnique({ where: { email } });',
      '  return Response.json({ exists: !!u });',
      '}',
    ].join('\n')), []);
  });
});

const CHECKOUT = [
  'export async function POST(req: Request) {',
  '  const { email } = await req.json();',
  '  const found = await stripe.customers.list({ email, limit: 1 });',
  "  const session = await stripe.checkout.sessions.create({ customer: found.data[0].id, mode: 'payment' });",
  '  return Response.json({ url: session.url });',
  '}',
].join('\n');

describe('body-identity-lookup: the route name never exempts', () => {
  for (const name of ['checkout', 'invite', 'subscribe', 'login', 'signup', 'reset', 'verify', 'auth/session']) {
    it(`fires: the checkout body under app/api/${name}/route.ts`, () => {
      assert.deepEqual(rules(CHECKOUT, `app/api/${name}/route.ts`), FIRES);
    });
  }
  it('fires: a handler that only mentions the word "password"', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const { email } = await req.json();',
      '  const user = await prisma.user.findUnique({ where: { email }, select: { password: false, name: true } });',
      '  return Response.json(user);',
      '}',
    ].join('\n')), FIRES);
  });
  it('fires: an unrelated session comparison does not vouch for the lookup', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const session = await getServerSession();',
      '  const ok = session.user.id === process.env.OWNER_ID;',
      '  const { email } = await req.json();',
      '  const customer = await prisma.customer.findFirst({ where: { email } });',
      '  return Response.json({ ok, customer });',
      '}',
    ].join('\n')), FIRES);
  });
  it('fires: the email read from searchParams and from body["email"]', () => {
    assert.deepEqual(rules([
      'export async function GET(req: Request) {',
      "  const email = new URL(req.url).searchParams.get('email');",
      '  const user = await prisma.user.findFirst({ where: { email } });',
      '  return Response.json(user);',
      '}',
    ].join('\n')), FIRES);
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const body = await req.json();',
      "  const email = body['email'];",
      '  const user = await prisma.user.findFirst({ where: { email } });',
      '  return Response.json(user);',
      '}',
    ].join('\n')), FIRES);
  });
  it('quiet: a related session comparison on the record still vouches', () => {
    assert.deepEqual(rules([
      'export async function POST(req: Request) {',
      '  const session = await getServerSession();',
      '  const { email } = await req.json();',
      '  const customer = await prisma.customer.findFirst({ where: { email } });',
      '  if (customer.ownerId !== session.user.id) return new Response(null, { status: 403 });',
      '  return Response.json(customer);',
      '}',
    ].join('\n')), []);
  });
});
