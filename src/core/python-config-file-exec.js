'use strict';
/**
 * Proof for python:exec / python:eval: the code is the contents of a file the
 * function was handed the PATH of, run by the function that opened it (the
 * `Config.from_pyfile` shape, flask src/flask/config.py:209):
 *
 *   def from_pyfile(self, filename, silent=False):
 *       filename = os.path.join(self.root_path, filename)
 *       with open(filename, mode="rb") as config_file:
 *           exec(compile(config_file.read(), filename, "exec"), d.__dict__)
 *
 * Proven from the finding's own code, for the call at the matched column:
 *   - the source is `<h>.read()` and `<h>` is bound by the enclosing
 *     `with open(<f>, ...) as <h>:` (so the text comes from that one file);
 *   - `<f>` is a parameter of the enclosing function, rebound ONLY by
 *     `<f> = os.path.join(self.<attr>, <f>)` (a path under the object's own
 *     root; at least one such line), never by a read of a request,
 *     environment or other source;
 *   - the function has no decorator (a `@app.route` view handing a URL
 *     segment to this shape is the defect, and keeps firing).
 * Loading a configuration file by path is the API's purpose, like `import`.
 * `exec(compile(request.args["c"], ...))` and a `<f>` rebound from anything
 * else are NOT proven and still fire (tests/python-config-file-exec.test.js).
 */

const { parseExpr } = require('./const-flow-parse');
const { pathTo, effectsOf, sourceLines } = require('./const-flow-python');

const WITH_OPEN = /^with\s+open\s*\(\s*([A-Za-z_]\w*)\s*(?:,[^()]*)?\)\s+as\s+([A-Za-z_]\w*)$/;
const JOIN_SELF = /^([A-Za-z_]\w*)\s*=\s*os\.path\.join\(\s*self\.[A-Za-z_]\w*\s*,\s*([A-Za-z_]\w*)\s*\)$/;

function firstArgumentText(content, i, col) {
  const { raw, masked } = sourceLines(content);
  let depth = 0;
  let out = '';
  let started = false;
  for (let k = i; k < raw.length && k < i + 8; k += 1) {
    for (let c = k === i ? col : 0; c < masked[k].length; c += 1) {
      const ch = masked[k][c];
      if (!started) { if (ch === '(') { started = true; depth = 1; } continue; }
      if ('([{'.includes(ch)) depth += 1;
      else if (')]}'.includes(ch)) { depth -= 1; if (depth === 0) return out.trim(); }
      else if (ch === ',' && depth === 1) return out.trim();
      out += raw[k][c];
    }
    out += ' ';
  }
  return null;
}

/** The `compile(<h>.read(), <f>, "exec")` shape: { handle, filename } or null. */
function compileOfRead(text) {
  const ast = parseExpr(text, 'py');
  if (!ast || ast.t !== 'call' || ast.f.t !== 'name' || ast.f.n !== 'compile' || ast.args.length !== 3) return null;
  const [src, file, mode] = ast.args;
  const readsHandle = src.t === 'call' && src.args.length === 0 && src.f.t === 'attr' && src.f.n === 'read' && src.f.o.t === 'name';
  if (!readsHandle || file.t !== 'name' || mode.t !== 'str' || mode.v !== 'exec') return null;
  return { handle: src.f.o.n, filename: file.n };
}

const decorated = (ctxPath) => {
  const { siblings, index } = ctxPath;
  return index > 0 && /^@/.test(siblings[index - 1].m);
};

/** Number of bindings of `name` in the def body when every one satisfies `ok(node)`, else -1. */
function onlyBindings(def, name, ok) {
  let fine = true;
  let count = 0;
  const visit = (nodes) => {
    for (const n of nodes) {
      const own = effectsOf([{ ...n, body: [], branches: [], clauses: [] }]).assigned;
      if (own.has(name)) { count += 1; if (!ok(n)) fine = false; }
      visit(n.body);
      for (const b of n.branches || []) visit(b.body);
      for (const c of n.clauses || []) visit(c.body);
    }
  };
  visit(def.body);
  return fine ? count : -1;
}

const ownRoot = (name) => (n) => {
  const j = JOIN_SELF.exec(n.r.replace(/\s+/g, ' ').trim());
  return n.kind === 'simple' && Boolean(j) && j[1] === name && j[2] === name;
};
const asHandle = (shape) => (n) => {
  const mm = WITH_OPEN.exec(n.r.replace(/\s+/g, ' ').trim());
  return n.kind === 'with' && Boolean(mm) && mm[1] === shape.filename && mm[2] === shape.handle;
};

function defParams(def) {
  const open = def.m.indexOf('(');
  const close = def.m.lastIndexOf(')');
  const names = new Set();
  if (open < 0 || close < open) return names;
  for (const piece of def.m.slice(open + 1, close).split(',')) {
    const n = /^[A-Za-z_]\w*/.exec(piece.trim().replace(/^\*+/, ''));
    if (n) names.add(n[0]);
  }
  return names;
}

/** exempt(line, lines, i, match, content): true when the sink at `match.index` is the config-file shape above. */
function isConfigFileExec(line, lines, i, m, content) {
  if (!m || typeof content !== 'string') return false;
  const text = firstArgumentText(content, i, m.index);
  const shape = text ? compileOfRead(text) : null;
  if (!shape) return false;
  const path = pathTo(content, i);
  if (!path) return false;
  const defAt = path.map((p) => p.node.kind).lastIndexOf('def');
  if (defAt < 0 || decorated(path[defAt])) return false;
  const def = path[defAt].node;
  const withs = path.slice(defAt + 1).map((p) => p.node).filter((n) => n.kind === 'with');
  const binds = withs.some((w) => {
    const mm = WITH_OPEN.exec(w.r.replace(/\s+/g, ' ').trim());
    return mm && mm[1] === shape.filename && mm[2] === shape.handle;
  });
  // The path must be RE-ROOTED under the object's own attribute (one or more `f = os.path.join(self.x, f)`): a bare
  // parameter handed straight to open() says nothing about where the file lives, and keeps firing.
  return binds && defParams(def).has(shape.filename) && onlyBindings(def, shape.filename, ownRoot(shape.filename)) >= 1
    && onlyBindings(def, shape.handle, asHandle(shape)) >= 0;
}

module.exports = { isConfigFileExec };
