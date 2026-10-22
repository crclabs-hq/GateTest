'use strict';

/**
 * GateTest Ops app — the owner queue (docs/ops/blocking-on-craig.json).
 *
 * The file is read from Gluecron main (the code of record; the box may be
 * behind), parsed and validated by the repo's own loader
 * (scripts/ops/blocking-on-craig.js — validate, ageDays, todayIso). Marking an
 * item done commits the change through the contents API, but only after the
 * edited document passes the same validator, and only when re-serialising the
 * file reproduces it byte for byte (so the commit changes the item and the
 * `updated` date and nothing else).
 */

const boc = require('../../../../scripts/ops/blocking-on-craig');
const { OWNER_QUEUE_PATH } = require('./config');
const { reasonOf } = require('./util');

/** Indent width used by the file, or null if it cannot be told. */
function indentOf(text) {
  const m = /\n( +)"/.exec(text);
  return m ? m[1].length : null;
}

function parseQueue(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('owner queue is not valid JSON'); }
  const errors = boc.validate(data);
  if (errors.length) throw new Error(`owner queue failed validation: ${errors[0]}`);
  return data;
}

async function buildOwner({ source, now = new Date() }) {
  const { text } = await source.readFile(OWNER_QUEUE_PATH, 'main');
  const data = parseQueue(text);
  const today = boc.todayIso(now);
  const items = data.items.map((i) => ({
    id: i.id, title: i.title, ageDays: boc.ageDays(i.since, today), priority: i.priority, step: i.step, where: i.where, done: i.done === true,
  }));
  items.sort((a, b) => Number(a.done) - Number(b.done) || a.priority - b.priority || b.ageDays - a.ageDays);
  return { items };
}

const fail = (status, code, error) => ({ status, body: { error, code, committed: false, reason: error } });

/** Serialise `data` the way `original` was written, or null when that cannot be proven. */
function serialiseLike(original, data) {
  const width = indentOf(original);
  if (!width) return null;
  const tail = original.endsWith('\n') ? '\n' : '';
  const same = JSON.stringify(JSON.parse(original), null, width) + tail === original;
  return same ? (next) => JSON.stringify(next, null, width) + tail : null;
}

/** Flip one item to done and commit it. `audit(outcome, detail)` records the attempt. */
async function markOwnerDone({ source, id, now = new Date(), audit }) {
  if (typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) return fail(400, 'bad_request', 'bad item id');
  let file;
  let data;
  try { file = await source.readFile(OWNER_QUEUE_PATH, 'main'); data = parseQueue(file.text); } catch (err) { return fail(502, 'not_checked', reasonOf(err)); }
  const item = data.items.find((i) => i.id === id);
  if (!item) return fail(404, 'unknown_item', 'no such item');
  if (item.done === true) return { status: 200, body: { committed: false, reason: 'already marked done' } };
  const write = serialiseLike(file.text, data);
  if (!write) return fail(422, 'format_unrecognised', 'the queue file is not in the format this action can safely rewrite');
  item.done = true;
  data.updated = boc.todayIso(now);
  const errors = boc.validate(data);
  if (errors.length) return fail(422, 'validation_failed', `refused: ${errors[0]}`);
  await audit('started', `owner ${id} done`);
  let res;
  try {
    res = await source.writeFile({ path: OWNER_QUEUE_PATH, text: write(data), message: `chore(ops): mark owner item ${id} done (from the Ops app)`, branch: 'main', sha: file.sha });
  } catch (err) { await audit('failed', reasonOf(err)); return fail(502, 'host_unreachable', 'the host did not answer the commit'); }
  if (!res || res.status < 200 || res.status >= 300) {
    const reason = `host refused the commit (HTTP ${res && res.status})`;
    await audit('refused_by_host', reason);
    return { status: 200, body: { committed: false, reason } };
  }
  const sha = (res.data && ((res.data.commit && res.data.commit.sha) || res.data.commitSha || res.data.sha)) || null;
  try {
    const again = parseQueue((await source.readFile(OWNER_QUEUE_PATH, 'main')).text);
    if (!again.items.some((i) => i.id === id && i.done === true)) throw new Error('item not done on main after the write');
  } catch (err) {
    await audit('unverified', reasonOf(err));
    return { status: 200, body: { committed: false, reason: `the host accepted the write but main does not show it: ${reasonOf(err)}` } };
  }
  await audit('committed', sha);
  return { status: 200, body: { committed: true, sha } };
}

module.exports = { buildOwner, markOwnerDone, indentOf, parseQueue };
