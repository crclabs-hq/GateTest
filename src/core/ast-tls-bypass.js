'use strict';

/**
 * AST-backed TLS certificate-validation bypass prover for JS/TS.
 *
 * Replaces fragile regex matching on raw lines with constant-propagating AST
 * analysis over Acorn (JS/MJS/CJS/JSX) and TypeScript (TS Compiler API or
 * Node built-in type-stripping + Acorn):
 *   - Catches constant/variable indirection (shorthand flags, aliased booleans,
 *     and member assignments disabling certificate verification)
 *   - Catches aliased/computed env bypasses (process.env destructuring,
 *     Object.assign into process.env, and numeric 0 assignments)
 *   - Eliminates false positives on TypeScript type/interface declarations
 *   - Performs AST-parent-chain graded TLS probe exemption (`tls.connect(...)`
 *     when the same file inspects `socket.authorized`, `getPeerCertificate()`, or `authorizationError`).
 */

const { parseProgram } = require('./ast-tls-parse');

const RULE_MESSAGES = {
  'js-reject-unauthorized': 'Disabling `rejectUnauthorized` turns off TLS certificate validation — every cert, including attacker-issued ones, is trusted. MITM risk.',
  'js-strict-ssl': 'Disabling `strictSSL` turns off TLS cert validation in the `request` / `superagent` / `got` family.',
  'js-insecure-flag': 'Enabling `insecure` turns off TLS validation in several HTTP-client configurations.',
  'js-env-bypass': 'Setting `NODE_TLS_REJECT_UNAUTHORIZED` to `"0"` globally disables TLS validation for the entire Node process. Every outbound HTTPS call becomes vulnerable to MITM.',
};

const BOOL_PROP_RULES = new Map([
  ['rejectUnauthorized', { id: 'js-reject-unauthorized', bad: false }],
  ['strictSSL', { id: 'js-strict-ssl', bad: false }],
  ['insecure', { id: 'js-insecure-flag', bad: true }],
]);

const ENV_VAR_NAME = 'NODE_TLS_REJECT_UNAUTHORIZED';
// Fast pre-filter: a file without any of these tokens cannot trigger any of the
// four TLS bypass rules (including string-concatenated env keys like
// "NODE_TLS_" + "REJECT_UNAUTHORIZED"), so skip AST parsing in O(n) scan time.
const CANDIDATE_RE = /rejectUnauthorized|strictSSL|insecure|NODE_TLS_|REJECT_UNAUTHORIZED/;

const UNKNOWN = Symbol('unknown');
const PROCESS_ENV = Symbol('process.env');
const PROCESS_OBJ = Symbol('process');

function evalConst(node, env) {
  if (!node) return UNKNOWN;
  switch (node.type) {
    case 'Literal':
      return node.value;
    case 'TemplateLiteral':
      if (node.expressions.length === 0 && node.quasis.length === 1) return node.quasis[0].value.cooked;
      return UNKNOWN;
    case 'Identifier':
      if (node.name === 'process') return PROCESS_OBJ;
      return env.has(node.name) ? env.get(node.name) : UNKNOWN;
    case 'UnaryExpression': {
      const arg = evalConst(node.argument, env);
      if (arg === UNKNOWN || arg === PROCESS_ENV || arg === PROCESS_OBJ) return UNKNOWN;
      if (node.operator === '!') return !arg;
      if (node.operator === '+') return +arg;
      if (node.operator === '-') return -arg;
      return UNKNOWN;
    }
    case 'BinaryExpression': {
      const left = evalConst(node.left, env);
      const right = evalConst(node.right, env);
      if (typeof left === 'string' && typeof right === 'string' && node.operator === '+') return left + right;
      return UNKNOWN;
    }
    case 'MemberExpression': {
      const obj = evalConst(node.object, env);
      const prop = memberPropName(node, env);
      if (obj === PROCESS_OBJ && prop === 'env') return PROCESS_ENV;
      return UNKNOWN;
    }
    case 'CallExpression': {
      if (node.callee && node.callee.type === 'Identifier' && node.arguments.length === 1) {
        const arg = evalConst(node.arguments[0], env);
        if (arg !== UNKNOWN && arg !== PROCESS_ENV && arg !== PROCESS_OBJ) {
          if (node.callee.name === 'Boolean') return Boolean(arg);
          if (node.callee.name === 'String') return String(arg);
        }
      }
      return UNKNOWN;
    }
    default:
      return UNKNOWN;
  }
}

function propKeyName(prop, env) {
  if (!prop) return null;
  if (!prop.computed) {
    if (prop.key && prop.key.type === 'Identifier') return prop.key.name;
    if (prop.key && prop.key.type === 'Literal') return String(prop.key.value);
    return null;
  }
  const v = evalConst(prop.key, env);
  return typeof v === 'string' ? v : null;
}

function memberPropName(node, env) {
  if (!node || node.type !== 'MemberExpression') return null;
  if (!node.computed) return node.property && node.property.type === 'Identifier' ? node.property.name : null;
  const v = evalConst(node.property, env);
  return typeof v === 'string' ? v : null;
}

function isZeroEnvValue(v) {
  return v === '0' || v === 0;
}

function calleeEndsWithConnect(callNode) {
  if (!callNode || callNode.type !== 'CallExpression') return false;
  const c = callNode.callee;
  if (!c) return false;
  if (c.type === 'Identifier') return c.name === 'connect';
  if (c.type === 'MemberExpression' && !c.computed && c.property && c.property.type === 'Identifier') {
    return c.property.name === 'connect';
  }
  return false;
}

function isObjectAssignToEnv(node, env) {
  if (!node || node.type !== 'CallExpression') return false;
  const c = node.callee;
  if (!c || c.type !== 'MemberExpression' || c.computed) return false;
  if (!c.object || c.object.type !== 'Identifier' || c.object.name !== 'Object') return false;
  if (!c.property || c.property.type !== 'Identifier' || c.property.name !== 'assign') return false;
  if (!node.arguments || node.arguments.length < 2) return false;
  return evalConst(node.arguments[0], env) === PROCESS_ENV;
}

function hasHandshakeInspection(root) {
  let found = false;
  function scan(node) {
    if (!node || typeof node !== 'object' || found) return;
    if (node.type === 'MemberExpression' && !node.computed && node.property && node.property.type === 'Identifier') {
      const prop = node.property.name;
      if (prop === 'getPeerCertificate' || prop === 'authorizationError') { found = true; return; }
      if (prop === 'authorized' && node.object && node.object.type === 'Identifier' && node.object.name === 'socket') { found = true; return; }
    }
    if (node.type === 'Identifier' && node.name === 'authorizationError') { found = true; return; }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) { for (const child of val) scan(child); }
      else if (val && typeof val === 'object' && val.type) scan(val);
    }
  }
  scan(root);
  return found;
}

const SERVER_CALLEE_NAMES = new Set([
  'createServer',
  'createSecureServer',
  'createHttpsServer',
  'createTlsServer',
  'Server',
]);

function calleeNameOf(node) {
  if (!node) return null;
  const c = node.callee;
  if (!c) return null;
  if (c.type === 'Identifier') return c.name;
  if (c.type === 'MemberExpression' && !c.computed && c.property && c.property.type === 'Identifier') {
    return c.property.name;
  }
  return null;
}

const FUNCTION_BOUNDARY_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'FunctionBodyWrapper',
]);

/**
 * In Node.js `https.createServer` / `tls.createServer` / `http2.createSecureServer`
 * (and server `TLSSocket` options carrying `isServer: true` or `requestCert`),
 * `rejectUnauthorized: false` configures optional client mTLS authentication
 * rather than disabling outbound server-certificate verification.
 */
function isTlsServerConfig(ancestors, env) {
  const obj = ancestors[ancestors.length - 1];
  if (obj && obj.type === 'ObjectExpression') {
    for (const prop of obj.properties || []) {
      if (prop.type !== 'Property') continue;
      const key = propKeyName(prop, env);
      if (key === 'requestCert') return true;
      if (key === 'isServer' && evalConst(prop.value, env) === true) return true;
    }
  }
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (FUNCTION_BOUNDARY_TYPES.has(anc.type)) return false;
    if (anc.type === 'CallExpression' || anc.type === 'NewExpression') {
      const name = calleeNameOf(anc);
      return Boolean(name && SERVER_CALLEE_NAMES.has(name));
    }
  }
  return false;
}

const JS_INSECURE_OPT_OUT_RE = /(?:^|[^a-z])(?:insecure|skip[_-]?cert[_-]?verify|self[_-]?signed|ignore[_-]?(?:ssl|tls|cert)|no[_-]?(?:ssl[_-]?)?verify|skip[_-]?(?:ssl|tls|verify)|disable[_-]?(?:ssl|tls|verify|cert)|bypass[_-]?ssl|unverified)(?:$|[^a-z])/i;
const JS_VERIFY_OPT_OUT_RE = /(?:^|[^a-z])(?:strict[_-]?ssl|reject[_-]?unauthorized|verify[_-]?(?:ssl|tls|cert|certs|hostname)|ssl[_-]?verify|validate[_-]?cert(?:ificate)?|check[_-]?hostname)(?:$|[^a-z])/i;
const camelSplit = (s) => s.replace(/([a-z])([A-Z])/g, '$1_$2');

function isOptOutWhen(node, expectTrue) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'UnaryExpression' && node.operator === '!') return isOptOutWhen(node.argument, !expectTrue);
  if (node.type === 'BinaryExpression' && /^(?:==|!=)=?$/.test(node.operator)) {
    const isEq = node.operator[0] === '=';
    const pair = (e, l) => l && l.type === 'Literal' && typeof l.value === 'boolean'
      && isOptOutWhen(e, (isEq ? l.value : !l.value) ? expectTrue : !expectTrue);
    return Boolean(pair(node.left, node.right) || pair(node.right, node.left));
  }
  if (node.type === 'LogicalExpression') {
    if (node.operator === '&&') {
      return expectTrue
        ? isOptOutWhen(node.left, true) || isOptOutWhen(node.right, true)
        : isOptOutWhen(node.left, false) && isOptOutWhen(node.right, false);
    }
    if (node.operator === '||') {
      return expectTrue
        ? isOptOutWhen(node.left, true) && isOptOutWhen(node.right, true)
        : isOptOutWhen(node.left, false) || isOptOutWhen(node.right, false);
    }
    return false;
  }
  if (node.type === 'ChainExpression') return isOptOutWhen(node.expression, expectTrue);
  let name = null;
  if (node.type === 'Identifier') name = node.name;
  else if (node.type === 'MemberExpression') {
    if (!node.computed && node.property && node.property.type === 'Identifier') name = node.property.name;
    else if (node.computed && node.property && node.property.type === 'Literal' && typeof node.property.value === 'string') name = node.property.value;
  }
  if (!name) return false;
  const norm = camelSplit(name);
  if (JS_INSECURE_OPT_OUT_RE.test(norm)) return expectTrue;
  if (JS_VERIFY_OPT_OUT_RE.test(norm)) return !expectTrue;
  return false;
}

function isInsideJsOptOutBranch(branches) {
  for (let i = branches.length - 1; i >= 0; i -= 1) {
    if (isOptOutWhen(branches[i].test, !branches[i].elseArm)) return true;
  }
  return false;
}

function isInsideTlsConnectCall(ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (FUNCTION_BOUNDARY_TYPES.has(anc.type)) return false;
    if (anc.type === 'CallExpression' || anc.type === 'NewExpression') {
      return anc.type === 'CallExpression' && calleeEndsWithConnect(anc);
    }
  }
  return false;
}

function bindPattern(pattern, value, env) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') {
    if (value === UNKNOWN) env.delete(pattern.name);
    else env.set(pattern.name, value);
    return;
  }
  if (pattern.type === 'ObjectPattern' && value === PROCESS_OBJ) {
    for (const prop of pattern.properties || []) {
      const k = prop.key && prop.key.type === 'Identifier' ? prop.key.name : null;
      if (k === 'env' && prop.value && prop.value.type === 'Identifier') env.set(prop.value.name, PROCESS_ENV);
    }
  }
}

/**
 * Analyze one JS/TS source file for TLS certificate-validation bypasses.
 * @param {string} code
 * @param {string} filePath
 * @param {{ ts?: object }} [options]
 * @returns {{ ok: boolean, reason?: string, findings: Array<{ id: string, line: number, message: string }> }}
 */
function analyzeJsTlsBypasses(code, filePath, options = {}) {
  if (!CANDIDATE_RE.test(code)) return { ok: true, findings: [] };
  const parsed = parseProgram(code, filePath, options);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, findings: [] };

  const program = parsed.program;
  const fileInspectsHandshake = hasHandshakeInspection(program);
  const findings = [];
  const seen = new Set();

  function emit(id, node) {
    const line = node && node.loc && node.loc.start ? node.loc.start.line : 1;
    const key = `${id}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ id, line, message: RULE_MESSAGES[id] });
  }

  function walk(node, env, ancestors, branches) {
    if (!node || typeof node !== 'object') return;

    if (node.type === 'IfStatement' || node.type === 'ConditionalExpression') {
      ancestors.push(node);
      if (node.test) walk(node.test, env, ancestors, branches);
      if (node.consequent) {
        branches.push({ test: node.test, elseArm: false });
        walk(node.consequent, new Map(env), ancestors, branches);
        branches.pop();
      }
      if (node.alternate) {
        branches.push({ test: node.test, elseArm: true });
        walk(node.alternate, new Map(env), ancestors, branches);
        branches.pop();
      }
      ancestors.pop();
      return;
    }

    if (node.type === 'BlockStatement' || node.type === 'FunctionDeclaration'
      || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'
      || node.type === 'FunctionBodyWrapper') {
      const childEnv = new Map(env);
      ancestors.push(node);
      if (Array.isArray(node.body)) {
        for (const stmt of node.body) walk(stmt, childEnv, ancestors, branches);
      } else if (node.body) {
        walk(node.body, childEnv, ancestors, branches);
      }
      ancestors.pop();
      return;
    }

    if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations || []) {
        if (decl.init) walk(decl.init, env, ancestors, branches);
        bindPattern(decl.id, evalConst(decl.init, env), env);
      }
      return;
    }

    if (node.type === 'AssignmentExpression' && node.operator === '=') {
      walk(node.right, env, ancestors, branches);
      if (node.left && node.left.type === 'Identifier') {
        bindPattern(node.left, evalConst(node.right, env), env);
      } else if (node.left && node.left.type === 'MemberExpression') {
        const objVal = evalConst(node.left.object, env);
        const propName = memberPropName(node.left, env);
        const rhsVal = evalConst(node.right, env);
        if (objVal === PROCESS_ENV && propName === ENV_VAR_NAME && isZeroEnvValue(rhsVal)) {
          emit('js-env-bypass', node);
        } else if (propName && BOOL_PROP_RULES.has(propName)) {
          const rule = BOOL_PROP_RULES.get(propName);
          if (rhsVal === rule.bad && !isInsideJsOptOutBranch(branches)) emit(rule.id, node);
        }
      }
      return;
    }

    if (node.type === 'CallExpression' && isObjectAssignToEnv(node, env)) {
      for (let i = 1; i < node.arguments.length; i += 1) {
        const arg = node.arguments[i];
        if (arg && arg.type === 'ObjectExpression') {
          for (const prop of arg.properties || []) {
            if (prop.type !== 'Property') continue;
            if (propKeyName(prop, env) === ENV_VAR_NAME && isZeroEnvValue(evalConst(prop.value, env))) {
              emit('js-env-bypass', prop);
            }
          }
        }
      }
    }

    if (node.type === 'Property') {
      const k = propKeyName(node, env);
      if (k && BOOL_PROP_RULES.has(k)) {
        const rule = BOOL_PROP_RULES.get(k);
        if (evalConst(node.value, env) === rule.bad) {
          if (rule.id === 'js-reject-unauthorized') {
            if (fileInspectsHandshake && isInsideTlsConnectCall(ancestors)) return;
            if (isTlsServerConfig(ancestors, env)) return;
          }
          if (isInsideJsOptOutBranch(branches)) return;
          emit(rule.id, node);
        }
      }
      if (node.value) {
        ancestors.push(node);
        walk(node.value, env, ancestors, branches);
        ancestors.pop();
      }
      return;
    }

    ancestors.push(node);
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'id' || key === 'params') continue;
      const val = node[key];
      if (Array.isArray(val)) { for (const child of val) walk(child, env, ancestors, branches); }
      else if (val && typeof val === 'object' && val.type) walk(val, env, ancestors, branches);
    }
    ancestors.pop();
  }

  walk(program, new Map(), [], []);
  return { ok: true, findings };
}

module.exports = { analyzeJsTlsBypasses };
