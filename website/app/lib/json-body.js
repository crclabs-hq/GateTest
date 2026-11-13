'use strict';

/**
 * The one way a route reads a JSON request body as a plain object.
 *
 * `await req.json()` happily returns `null`, an array, a number or a string, and
 * the next line (`body.url`) then throws a TypeError the framework turns into a
 * bare 500. This answers `null` for every one of those and for unparseable
 * input, so a route has a single branch: `if (!body) return 400`.
 *
 *   const body = await readJsonObject(req);
 *   if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
 *
 * Fields of the object are still `unknown`: the route type-checks each one it uses.
 */

/** @param {{ json: () => Promise<unknown> }} req
 *  @returns {Promise<Record<string, unknown> | null>} */
async function readJsonObject(req) {
  let parsed;
  try {
    parsed = await req.json();
  } catch {
    return null; // error-ok: unparseable input is the caller's 400, not ours to throw
  }
  return isPlainObject(parsed) ? parsed : null;
}

/** @param {unknown} value */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

module.exports = { readJsonObject, isPlainObject };
