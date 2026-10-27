'use strict';
/**
 * The server half of `?ref=` attribution (GT-D.1): which channel a funnel
 * event came by.
 *
 * A GateTest page that was opened from a printed link repeats the channel as
 * the `x-gt-ref` request header on the calls that book a funnel step
 * (adoption-client.ts). A route that books one reads it here. The header can
 * only ever be one of REF_CHANNELS (src/core/attribution.js), so nothing a
 * client sends can put free text in the table; a missing or unknown value
 * books as 'unattributed'. There is no cookie: the Cookie Policy lists
 * strictly necessary cookies only, and a channel cookie would not be one.
 *
 * Plain CJS (route handlers and node --test both require it).
 */

const { REF_HEADER, refOf } = require('./attribution');
const { recordAdoptionEvent, subjectOf, channelOf } = require('./adoption-events');

/**
 * The valid channel in a request's headers (a Headers object, or anything with
 * `.get(name)`), or null.
 *
 * @param {{ get(name: string): string|null }|null|undefined} headers
 */
function refFromHeaders(headers) {
  try {
    return refOf(headers && typeof headers.get === 'function' ? headers.get(REF_HEADER) : null);
  } catch {
    return null; // error-ok: an unreadable header carries no channel
  }
}

/**
 * Book one funnel event with the channel the request carries.
 * `subject` is the id that makes the event count once (a scan id, a checkout
 * session id, an installation id); omit it for an event that counts each time.
 * Never throws; resolves to recordAdoptionEvent's answer.
 *
 * @param {{ get(name: string): string|null }|null|undefined} headers  the request's headers
 * @param {string} event  one of adoption-events EVENTS
 * @param {{ kind: string, id: unknown }} [subject]
 * @param {{ sql?: Function }} [opts]
 */
async function trackFunnel(headers, event, subject, opts = {}) {
  return recordAdoptionEvent({
    event,
    channel: channelOf(refFromHeaders(headers)),
    subject: subject ? subjectOf(subject.kind, subject.id) : null,
  }, opts);
}

module.exports = { refFromHeaders, trackFunnel };
