'use strict';
/**
 * The structural pass over one JS file's reads, run once after the line loop from
 * indexes built once per file. A read inside a `runtimeEnv` object the file's
 * schema names is deferred to that schema (schema.js); every other read still
 * unguarded is guarded only when a test of its key dominates it (guards-js.js),
 * or, for a read bound to a name, the binding's own tests do (binding.js).
 */
const { analyzeControls, dominated } = require('./guards-js');
const { buildSchema } = require('./schema');
const { boundGuarded, nearChecked } = require('./binding');

function watchSet(s, reads) {
  s.watch = new Set(reads.filter((r) => r.bind && !r.ref.guarded).map((r) => r.bind));
  s.watchRe = s.watch.size
    ? new RegExp(`(?<![\\w$.])(?:${[...s.watch].map((n) => n.replace(/\$/g, '\\$')).join('|')})(?![\\w$])`)
    : null;
}

function deferToSchema(r, entry, reported, record, rel) {
  r.ref.guarded = true;
  r.ref.form = 'runtime-env';
  if (reported.has(r.key)) return;
  reported.add(r.key);
  if (entry.required) record(r.key, { file: rel, line: entry.line, guarded: false, lang: 'js', form: 'schema-required' });
  else record(r.key, { file: rel, line: r.i + 1, guarded: true, lang: 'js', form: 'schema-optional' });
}

function judgeStructure(ctx, reads, record, rel) {
  const hasRuntimeEnv = ctx.masked.some((l) => l.includes('runtimeEnv'));
  if (!hasRuntimeEnv && reads.every((r) => r.ref.guarded)) return;
  const s = ctx.structure();
  watchSet(s, reads);
  analyzeControls(s);
  const starts = ctx.lineStart();
  const schema = hasRuntimeEnv ? buildSchema(ctx, s) : null;
  const reported = new Set();
  for (const r of reads) {
    const p = starts[r.i] + r.start;
    const entry = schema && schema.spans.some((sp) => p > sp.open && p < sp.close) ? schema.entries.get(r.key) : undefined;
    if (entry) deferToSchema(r, entry, reported, record, rel);
    else if (!r.ref.guarded && dominated(s, p, r.key, starts[r.i] + r.end)) r.ref.guarded = true;
    else if (!r.ref.guarded && r.bind && boundGuarded(ctx, s, r, ctx.lines[r.i])) r.ref.guarded = true;
  }
}

module.exports = { judgeStructure, nearChecked };
