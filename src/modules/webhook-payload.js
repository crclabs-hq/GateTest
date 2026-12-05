/**
 * Webhook Payload Validator — catches unvalidated incoming webhook payloads.
 *
 * Webhook handlers that accept `req.body` without parsing/validating the
 * shape are vulnerable to:
 *   - Type confusion (body.amount is a string not a number → billing drift).
 *   - Missing fields causing silent undefined → downstream NaN / null writes.
 *   - Prototype pollution if the body is used in object spread.
 *   - Injection if body fields flow to database queries.
 *
 * Detection:
 *   1. Find webhook route handlers (POST routes at /webhook*, /events*, /hook*,
 *      or any route file in a webhooks/ directory).
 *   2. Check if the handler validates req.body before use.
 *   3. Flag handlers that access req.body.* properties directly without a
 *      prior schema.parse() / schema.safeParse() / Joi.validate() / ajv.validate()
 *      call.
 *
 * Validation signals recognised:
 *   - Zod: .parse(req.body) / .safeParse(req.body) / .parseAsync(req.body)
 *   - Joi: schema.validate(req.body) / Joi.object().validate(req.body)
 *   - Yup: schema.validate(req.body) / schema.validateSync(req.body)
 *   - ajv: ajv.validate(schema, req.body) / validate(req.body)
 *   - A schema parse/validate given an alias of the body: `const e = req.body; schema.safeParse(e)`
 *   - Manual: typeof req.body.X === / req.body.X !== undefined
 *   - Stripe/GitHub sig: stripe.webhooks.constructEvent / crypto.createHmac
 */

'use strict';

const fs   = require('fs');
const { repoRelative } = require('../core/repo-path');
const BaseModule    = require('./base-module');
const { makeAutoFix } = require('../core/ai-fix-engine');
const { ROUTE_OBJECTS, hasMutatingHandler } = require('../core/route-grammar');
const { maskSource } = require('../core/source-strip');
const { signatureHeaderRead, verifiesBeforeUse, authGateBeforeUse } = require('../core/webhook-verification');

// Route-level verification evidence: `router.use(verifyWebhook)` registered earlier in the file, and a Nest `@UseGuards(...Signature...Guard)`.
const SIGNATURE_MW_RE = /signature|hmac|webhook|verif/i;
// `<receiver>.use(<args>)`. Anchored on the literal `.use(` and the receiver read backwards, so a long identifier is read once (the
// old `\b[\w$]+\s*\.\s*use` restarted at every position of a `$token$` run: 64 KB took 12 s). Same matches, same `index` (the
// receiver's first `\b`).
const USE_CALL_RE = /\.\s*use\s*\(([^)]{0,200})\)/g;
const isWordCh = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isIdentCh = (c) => isWordCh(c) || c === 36;
function useCalls(text) {
  const out = [];
  const re = new RegExp(USE_CALL_RE.source, 'g');
  let floor = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    let e = m.index;
    while (e > floor && /\s/.test(text[e - 1])) e--;
    let s = e;
    while (s > floor && isIdentCh(text.charCodeAt(s - 1))) s--;
    let p = s;
    while (p < e && (p > 0 && isWordCh(text.charCodeAt(p - 1))) === isWordCh(text.charCodeAt(p))) p++;
    if (p >= e) { re.lastIndex = m.index + 1; continue; }
    out.push({ index: p, args: m[1] });
    floor = re.lastIndex;
  }
  return out;
}
const GUARD_RE = /@UseGuards\s*\(([^)]{0,200})\)/g;

// ─── patterns ─────────────────────────────────────────────────────────────

// A webhook route is a POST whose PATH says so. The registering object
// comes from the shared route grammar (src/core/route-grammar.js): until
// 2026-09-05 only `app|router|fastify|server` were known, so a Hono, Koa,
// Elysia or `api.post('/webhooks/stripe', …)` handler, and every NestJS
// `@Post('webhook')`, was never a webhook to this module (KI #106).
// notify / push / pull / receive were here and made internal endpoints (`/internal/notify`, `/api/push/subscribe`) webhooks:
// a route is a webhook receiver when its path says webhook, hook, event(s), callback or ipn.
const WEBHOOK_PATH_WORDS = String.raw`(?:webhook|hook|event|callback|ipn)`;
const WEBHOOK_ROUTE_RE = new RegExp(
  String.raw`\b${ROUTE_OBJECTS}\s*\.\s*post\s*\(\s*['"\x60]([^'"\x60,]*${WEBHOOK_PATH_WORDS}[^'"\x60,]*)['"\x60]`, 'gi',
);
// Any POST route: its path need not say webhook. It is a webhook receiver anyway when its handler READS a provider
// signature header (`stripe-signature`, `x-hub-signature-256`, `x-slack-signature`, any `*-hmac-*`).
const ANY_POST_ROUTE_RE = new RegExp(String.raw`\b${ROUTE_OBJECTS}\s*\.\s*post\s*\(\s*['"\x60]([^'"\x60,]*)['"\x60]`, 'gi');
const WEBHOOK_DECORATOR_RE = new RegExp(
  String.raw`@Post\s*\(\s*['"\x60]([^'"\x60]*${WEBHOOK_PATH_WORDS}[^'"\x60]*)['"\x60]\s*\)`, 'gi',
);

// The payload being read, in the frameworks the grammar covers: Express /
// Koa `req.body.x`, Fastify `request.body.x`, Koa `ctx.request.body`, Next
// App Router / Hono / Elysia `await req.json()` / `await c.req.json()`.
// Excludes Fetch API ReadableStream methods (`req.body.getReader()`) used by raw-body helpers.
const BODY_ACCESS_RE   = /\b(?:req|request)\s*\.\s*body\s*\.\s*(?!(?:getReader|pipeTo|pipeThrough|cancel|tee|locked|values)\b)[a-zA-Z_$]|\bctx\s*\.\s*request\s*\.\s*body\b|\bawait\s+(?:req|request|c\s*\.\s*req)\s*\.\s*json\s*\(/;

// Shape/schema validation only. A signature header, an HMAC or a verifier call is NOT here: reading or mentioning one
// proves nothing, so verification is credited only when it gates the body use (src/core/webhook-verification.js).
const VALIDATION_SIGNALS = [
  // Zod / Valibot / any schema library with a parse: `schema.parse(req.body)`,
  // `.safeParse(await req.json())`, `v.parse(Schema, body)`
  /\.(?:parse|safeParse|parseAsync|safeParseAsync)\s*\(\s*(?:await\s+)?(?:req|request|body|payload|json|data|c\s*\.\s*req)/,
  /\bv\s*\.\s*(?:parse|safeParse)\s*\(/,
  // Fastify route schema — the framework validates before the handler runs
  /\bschema\s*:\s*\{[^}]*\bbody\s*:/,
  // NestJS: a typed `@Body()` DTO goes through the ValidationPipe
  /@Body\s*\(\s*\)\s*[a-zA-Z_$][\w$]*\s*:\s*[A-Z][\w$]*/,
  // TypeBox / ajv compiled validators
  /\bValue\s*\.\s*(?:Check|Decode)\s*\(/,
  // Joi
  /\.validate\s*\(\s*(?:req|request)\s*\.\s*body/,
  // Yup
  /\.validateSync\s*\(\s*(?:req|request)\s*\.\s*body/,
  // ajv
  /validate\s*\(\s*(?:schema|[a-zA-Z]+Schema)\s*,\s*(?:req|request)\s*\.\s*body/,
  // Manual type checks
  /typeof\s+(?:req|request)\s*\.\s*body/,
];

// The body held in a name: `const event = req.body`, `const { data } = await req.json()`.
// Aliases are tracked inside one handler; an alias is "used" when the name
// appears anywhere beyond its own declaration.
const BODY_SOURCE = String.raw`(?:await\s+)?\(?\s*(?:(?:req|request)\s*\.\s*body|ctx\s*\.\s*request\s*\.\s*body|(?:req|request|c\s*\.\s*req)\s*\.\s*json\s*\(\s*\))(?!\s*\??\.\s*[A-Za-z_$])`;
const BODY_ALIAS_RE = new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*${BODY_SOURCE}`, 'g');
const BODY_DESTRUCT_RE = new RegExp(String.raw`\b(?:const|let|var)\s*\{([^}]*)\}\s*(?::[^=;]+)?=\s*${BODY_SOURCE}`, 'g');
const SCHEMA_CALL = String.raw`\.\s*(?:parse|safeParse|parseAsync|safeParseAsync|validate|validateSync|validateAsync|Check|Decode)\s*\(\s*(?:[\w$.]+\s*,\s*)?(?:await\s+)?`;

/** Names that hold the request body (aliases) and names destructured out of it, in one handler. */
function bodyAliases(body) {
  const aliases = new Set();
  const destructured = new Set();
  for (const m of body.matchAll(BODY_ALIAS_RE)) aliases.add(m[1]);
  for (const m of body.matchAll(BODY_DESTRUCT_RE)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(':').pop().split('=')[0].replace(/^\.\.\./, '').trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) destructured.add(name);
    }
  }
  return { aliases, destructured, any: aliases.size + destructured.size > 0 };
}

/** The payload is read through an alias or a destructure (the name is used past its declaration). */
function aliasBodyAccessed(body) {
  const { aliases, destructured, any } = bodyAliases(body);
  if (!any) return false;
  if (destructured.size > 0) return true; // pulling fields out of the raw body is the access
  return [...aliases].some((name) => {
    const tokens = body.match(new RegExp(String.raw`(?<![\w$.])${name.replace(/\$/g, '\\$')}(?![\w$])`, 'g')) || [];
    return tokens.length > 1; // the declaration is one of them
  });
}

/** A schema parse / validate call is given the alias: `schema.safeParse(event)`. */
function aliasValidated(body) {
  const { aliases } = bodyAliases(body);
  return [...aliases].some((name) => {
    const n = name.replace(/\$/g, '\\$');
    return new RegExp(`${SCHEMA_CALL}${n}\\b`).test(body)
      || new RegExp(String.raw`\bvalidate\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*${n}\b`).test(body);
  });
}

// ─── module ────────────────────────────────────────────────────────────────


/**
 * Is `name` a whole path SEGMENT of `rel`? `rel.includes('node_modules')`
 * is a substring test — it also matches a directory merely CONTAINING the
 * word. Same mistake as `.includes('.git')` matching `.github`.
 */
function hasSegment(rel, name) {
  return typeof rel === 'string' && rel.split(/[\\/]+/).includes(name);
}

class WebhookPayloadValidator extends BaseModule {
  constructor() {
    super('webhookPayload', 'Webhook Payload Validator — catches webhook handlers that use req.body without validation');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const extensions  = ['.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs', '.mts', '.cts'];
    const files       = this._collectFiles(projectRoot, extensions);

    let webhookHandlers = 0;
    let unvalidated     = 0;
    let notChecked      = 0;
    const opts = { limit: config.webhookStepBudget };

    for (const file of files) {
      const rel = repoRelative(projectRoot, file);
      if (hasSegment(rel, 'node_modules') || hasSegment(rel, '.next') || this._isTestPath(rel)) continue;

      let content;
      try { content = fs.readFileSync(file, 'utf-8'); } catch { continue; }

      // A file that IS a webhook handler by its path — a `webhooks/` or
      // `events/` directory, or `webhook` in the basename. `includes('/hook')`
      // used to match `src/hooks/useAuth.ts` (React hooks) and read the whole
      // file as one handler body (2026-09-05); a bare hooks/ dir is not a
      // webhook unless the file actually defines a POST handler.
      const relUnix = rel.replace(/\\/g, '/').toLowerCase();
      const isWebhookFile = (
        /(?:^|\/)(?:webhooks?|events)\//.test(relUnix) ||
        /webhook[^/]*$/.test(relUnix) ||
        (/(?:^|\/)hooks?\//.test(relUnix) && hasMutatingHandler(content))
      );

      // Strings and comments blanked, offsets kept: every decision below is made on code, never on a comment or a string.
      const masked = maskSource(content, rel);

      // Extract handler bodies for webhook routes; prefer explicit route registrations
      // even inside webhook-named files so route-level signature/auth middleware is preserved.
      const extracted = this._extractWebhookHandlers(content, masked, isWebhookFile);
      const handlerBodies = extracted.length > 0
        ? extracted
        : (isWebhookFile ? [{ body: content, route: rel, line: 1, start: 0, middleware: '' }] : []);
      const uses = useCalls(masked).filter((m) => SIGNATURE_MW_RE.test(m.args)).map((m) => m.index);

      for (const { body, route, line, start, middleware: routeMw } of handlerBodies) {
        const middleware = `${routeMw} ${uses.some((u) => start === 0 || u < start) ? 'verifyWebhookSignature' : ''} ${this._guardsBefore(masked, start)}`;
        webhookHandlers++;
        const code = masked.slice(start, start + body.length);

        // Check if body is accessed
        if (!BODY_ACCESS_RE.test(code) && !aliasBodyAccessed(code)) continue;

        // Shape validation, or a verification that gates the body use
        const shape = VALIDATION_SIGNALS.some(re => re.test(code)) || aliasValidated(code);
        const verified = shape ? true : verifiesBeforeUse(code, body, { masked, raw: content }, opts);
        const gated = verified === false ? authGateBeforeUse(code, middleware, opts) : false;
        if (verified === null || gated === null) {
          // the analysis hit its counted step budget: say so, never a verdict (Doctrine 1 and 6)
          notChecked++;
          result.addCheck(`webhook-payload:not-checked:${rel}:${route || 'handler'}`, true, {
            severity: 'info', notChecked: true, file: rel, line,
            message: `Webhook handler at \`${rel}:${line}\` not checked: it is too large or too deeply nested for the verification analysis (counted step budget reached), so no verdict is given`,
          });
          continue;
        }
        if (verified) continue;

        unvalidated++;
        const authenticated = gated;
        const signatureOnly = signatureHeaderRead(code, body);
        const what = signatureOnly ? 'a signature header is read but never verified (nothing compares it before the body is used)' : 'accesses `req.body.*` without schema validation';
        result.addCheck(`webhook-payload:unvalidated:${rel}:${route || 'handler'}`, false, {
          severity: authenticated ? 'warning' : 'error',
          message: authenticated
            ? `Authenticated callback at \`${rel}:${line}\` reads \`req.body\` without schema validation (an auth check that exits on failure precedes the body use, so this is not an open webhook)`
            : `Webhook handler at \`${rel}:${line}\` ${what}`,
          file: rel,
          line,
          fix: `Add Zod validation: \`const payload = PayloadSchema.safeParse(req.body); if (!payload.success) return res.status(400).json({ error: 'Invalid payload' });\``,
          autoFix: makeAutoFix(
            file,
            'webhook-payload:unvalidated',
            `Webhook handler accesses req.body without schema validation`,
            line,
            `Add Zod schema validation: const schema = z.object({...}); const payload = schema.safeParse(req.body); if (!payload.success) return 400`
          ),
        });
      }
    }

    if (webhookHandlers === 0) {
      result.addCheck('webhook-payload:no-webhooks', true, {
        severity: 'info',
        message: 'No webhook handlers detected',
      });
      return;
    }

    if (unvalidated === 0 && notChecked === 0) {
      result.addCheck('webhook-payload:all-validated', true, {
        severity: 'info',
        message: `All ${webhookHandlers} webhook handler(s) validate their payload`,
      });
    }
  }

  _extractWebhookHandlers(content, masked = content, isWebhookFile = false) {
    const handlers = [];
    const seen = new Set();
    const take = (index, route, body, middleware = '') => {
      const start = content.indexOf(body, index);
      if (start < 0 || seen.has(start)) return;
      seen.add(start);
      handlers.push({ body, route, line: content.slice(0, index).split(/\r?\n/).length, start, middleware });
    };
    for (const re of [WEBHOOK_ROUTE_RE, WEBHOOK_DECORATOR_RE]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(content)) !== null) {
        if (masked[m.index] !== content[m.index]) continue;
        // For a decorator the body is the method that follows; its
        // signature (`@Body() dto: CreateDto`) is part of what we judge.
        let body;
        if (re === WEBHOOK_DECORATOR_RE) {
          const fn = this._extractFunctionBody(content, m.index + m[0].length);
          body = content.slice(m.index, content.indexOf(fn, m.index + m[0].length) + fn.length); // decorator + signature + body, contiguous
        } else {
          body = this._extractFunctionBody(content, m.index);
        }
        take(m.index, m[1], body, this._middlewareBetween(masked, m.index + m[0].length, content.indexOf(body, m.index)));
      }
      re.lastIndex = 0;
    }
    // A route whose path does not say webhook is still a receiver when in a webhook file (excluding CRUD management subpaths) or when its handler reads a provider signature header.
    const MGMT_ROUTE_RE = /^\/(?:configure|config|verify|register|create|settings|test|retry)(?:\/|$)/i;
    ANY_POST_ROUTE_RE.lastIndex = 0;
    let any;
    while ((any = ANY_POST_ROUTE_RE.exec(content)) !== null) {
      if (masked[any.index] !== content[any.index]) continue;
      const body = this._extractFunctionBody(content, any.index);
      const start = content.indexOf(body, any.index);
      if (start < 0 || seen.has(start)) continue;
      if ((isWebhookFile && !MGMT_ROUTE_RE.test(any[1])) || signatureHeaderRead(masked.slice(start, start + body.length), body)) take(any.index, any[1], body, this._middlewareBetween(masked, any.index + any[0].length, start));
    }
    return handlers;
  }

  /** Nest guards on the method or its class that name a signature check: returns text AUTH_MIDDLEWARE_RE reads. */
  _guardsBefore(masked, start) {
    const scope = masked.slice(Math.max(0, start - 1500), start + 1);
    return [...scope.matchAll(GUARD_RE)].filter((m) => SIGNATURE_MW_RE.test(m[1])).map(() => 'verifyWebhookSignature').join(' ');
  }

  /** The route's middleware arguments: the text between the path and the handler (`, requireAuth, async (req, res) =>`). */
  _middlewareBetween(masked, from, bodyStart) {
    if (bodyStart < from) return '';
    const between = masked.slice(from, bodyStart);
    const handler = between.search(/\b(?:async|function)\b|\(\s*(?:req|request|ctx|c)\b|\b(?:req|request|ctx|c)\s*=>/);
    return handler === -1 ? between : between.slice(0, handler);
  }

  _extractFunctionBody(content, startIdx) {
    let depth = 0;
    let start = -1;
    for (let i = startIdx; i < Math.min(startIdx + 3000, content.length); i++) {
      if (content[i] === '{') {
        if (start === -1) start = i;
        depth++;
      } else if (content[i] === '}') {
        depth--;
        if (depth === 0 && start !== -1) return content.slice(start, i + 1);
      }
    }
    return content.slice(startIdx, startIdx + 500);
  }
}

module.exports = WebhookPayloadValidator;
