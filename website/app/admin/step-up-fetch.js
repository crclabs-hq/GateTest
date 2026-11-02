'use strict';
/**
 * The client half of step-up for destructive admin calls (Plain JS so
 * tests/admin-step-up-ui.test.js can run it under node).
 *
 * A guarded route answers 403 { error: "step_up_required" }. This sends the
 * request; on that answer it asks the caller's prompt (`guarded`, which is
 * useStepUp().guarded: it opens the dialog, waits, retries ONCE) and sends the
 * request again. If the admin cancels, the ORIGINAL refusal is returned, so
 * the caller's normal "HTTP 403: step_up_required" error path still shows and
 * nothing claims the action happened.
 */

/** True for the 403 the server's step-up gate sends (reads a clone: the body stays readable). */
async function isStepUpRequired(res) {
  if (!res || res.status !== 403) return false;
  try {
    const body = await res.clone().json();
    return Boolean(body) && body.error === 'step_up_required';
  } catch {
    return false;
  }
}

/**
 * @param {(fn: () => Promise<Response>) => Promise<Response>} guarded  runWithStepUp bound to the dialog
 * @param {typeof fetch} fetchImpl
 */
async function fetchWithStepUp(guarded, fetchImpl, input, init) {
  let refused = null;
  try {
    return await guarded(async () => {
      const res = await fetchImpl(input, init);
      if (await isStepUpRequired(res)) {
        refused = res;
        const err = new Error('step_up_required');
        err.code = 'step_up_required';
        throw err;
      }
      return res;
    });
  } catch (err) {
    if (refused && err && err.code === 'step_up_required') return refused;
    throw err;
  }
}

module.exports = { isStepUpRequired, fetchWithStepUp };
