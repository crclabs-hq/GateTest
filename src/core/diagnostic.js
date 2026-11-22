'use strict';

/**
 * The raw reason a check failed, kept apart from the sentence a customer reads.
 *
 * A caught exception's text ("API 401: invalid x-api-key", "Cannot read properties of
 * undefined", "socket hang up", a provider body that names a vendor) is for the person
 * debugging on their own machine. On a hosted scan it reached the customer inside the
 * check's `message`. The ONE rule, defined here:
 *
 *   - `message` is an AUTHORED sentence: what could not be checked, in plain words, no
 *     vendor or model name, no exception text.
 *   - the raw text goes in `diagnostic` (a string, at most DIAGNOSTIC_MAX characters) on
 *     the same check. The CLI console and the JSON report print it; hosted serializers
 *     drop it. It is never merged into `message`, `details` or `suggestion`.
 *
 * `tests/module-error-text-diagnostic.test.js` fails when a caught error's text flows into
 * a message instead.
 */

const DIAGNOSTIC_MAX = 500;

/** The raw text of anything thrown (an Error, a string, a bare value), capped. Never throws. */
function diagnosticText(err, max = DIAGNOSTIC_MAX) {
  let text;
  try {
    if (err instanceof Error) text = typeof err.message === 'string' ? err.message : '';
    else if (err && typeof err === 'object' && typeof err.message === 'string') text = err.message;
    else if (typeof err === 'string') text = err;
    else if (err === undefined || err === null) text = '';
    else text = String(err);
  } catch {
    text = '';
  }
  text = text.trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Details for `result.addCheck(name, false, details)` from an authored sentence and the error.
 * `extra` carries the rest (severity, notChecked, file, ...); it cannot override `message`.
 * With no raw text the `diagnostic` key is omitted (nothing to show, never an empty string).
 */
function failureDetails(sentence, err, extra = {}) {
  const out = { ...extra, message: String(sentence) };
  const diagnostic = diagnosticText(err);
  if (diagnostic) out.diagnostic = diagnostic;
  else delete out.diagnostic;
  return out;
}

/**
 * For a check whose `details` list carries one raw error per entry (a page that failed to load,
 * a link that could not be fetched): returns `{ details, diagnostic }` with `key` removed from
 * every entry and the distinct raw values joined into the one `diagnostic`. Spread into addCheck.
 */
function splitDiagnostics(entries, key = 'error') {
  const raw = [];
  const details = (Array.isArray(entries) ? entries : []).map((entry) => {
    if (!entry || typeof entry !== 'object' || !(key in entry)) return entry;
    const { [key]: value, ...rest } = entry;
    const text = diagnosticText(value);
    if (text && !raw.includes(text)) raw.push(text);
    return rest;
  });
  const diagnostic = diagnosticText(raw.join('; '));
  return diagnostic ? { details, diagnostic } : { details };
}

/**
 * A diagnostic as one printable terminal line. The text can come from a hostile site (an error
 * body, a page title), so control characters never reach the user's terminal: OSC and CSI/ESC
 * sequences, C0 controls except tab, DEL and C1 controls are removed; the first line is kept.
 */
function printableDiagnostic(text) {
  const s = String(text == null ? '' : text)
    .replace(/(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g, '') // OSC
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\u001b[@-Z\\-_]|\u001b[ -/]*[0-~]/g, '') // other ESC sequences
    .split(/\r?\n/)[0];
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim();
}

module.exports = { DIAGNOSTIC_MAX, diagnosticText, failureDetails, splitDiagnostics, printableDiagnostic };
