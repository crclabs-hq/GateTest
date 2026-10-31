/**
 * /admin/secrets — pure logic for the table's "where does this value come
 * from" column. Plain CommonJS so node:test can require it; nothing here ever
 * sees a secret value (the listing sends names and fingerprints only).
 *
 * GateTest's own vault is the only source of truth for its runtime secrets
 * (ADR-007), so there is no external source to describe.
 */

/**
 * Where a row's live value comes from.
 *
 * @param {{ kind?:string }|undefined} origin
 * @param {string} [_sourceState]  accepted for the table's call; the vault is the only source (ADR-007)
 * @returns {{ label:string, detail:string, fingerprint:string }}
 */
function originView(origin, _sourceState) {
  switch (origin && origin.kind) {
    case 'local-override':
      return { label: 'Local store (platform.env)', detail: '', fingerprint: '' };
    case 'env-file':
      return { label: 'Env file (.env.local)', detail: '', fingerprint: '' };
    case 'process':
      return { label: 'Process environment', detail: 'no file here accounts for it', fingerprint: '' };
    case 'none':
      return { label: 'Not set', detail: '', fingerprint: '' };
    default:
      return { label: '', detail: '', fingerprint: '' };
  }
}

/** One string for a tooltip / screen reader from a reasons.js controlReason answer; '' when the control is enabled. */
function reasonText(r) {
  return r ? `${r.title}. ${r.fix}` : '';
}

module.exports = { originView, reasonText };
