/**
 * B2B tax-id validation and the invoice reverse-charge note (GT-C.11). Pure, zero-dependency.
 * Format and checksum only: this never claims a number is registered. Registration lookup (VIES, ABR)
 * is Stripe's job at checkout (tax_id_collection) and is reported there, so a result here is "format
 * valid", never "verified with the tax authority".
 *
 * Reverse charge applies only to cross-border supplies taxed by the customer (EU and UK VAT). GST
 * regimes (AU, NZ, IN, SG, CA) record the business id on the invoice and charge local tax as usual.
 */

const EU_VAT = {
  AT: /^ATU\d{8}$/, BE: /^BE[01]\d{9}$/, BG: /^BG\d{9,10}$/, CY: /^CY\d{8}[A-Z]$/, CZ: /^CZ\d{8,10}$/,
  DE: /^DE\d{9}$/, DK: /^DK\d{8}$/, EE: /^EE\d{9}$/, EL: /^EL\d{9}$/, ES: /^ES[A-Z0-9]\d{7}[A-Z0-9]$/,
  FI: /^FI\d{8}$/, FR: /^FR[A-Z0-9]{2}\d{9}$/, HR: /^HR\d{11}$/, HU: /^HU\d{8}$/, IE: /^IE\d[A-Z0-9+*]\d{5}[A-Z]{1,2}$/,
  IT: /^IT\d{11}$/, LT: /^LT(\d{9}|\d{12})$/, LU: /^LU\d{8}$/, LV: /^LV\d{11}$/, MT: /^MT\d{8}$/,
  NL: /^NL\d{9}B\d{2}$/, PL: /^PL\d{10}$/, PT: /^PT\d{9}$/, RO: /^RO\d{2,10}$/, SE: /^SE\d{12}$/,
  SI: /^SI\d{8}$/, SK: /^SK\d{10}$/,
};
const GB_VAT = /^GB(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/;
const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const SG_GST = /^(M\d{8}[A-Z]|\d{9}[A-Z])$/;
const CA_GST_HST = /^\d{9}RT\d{4}$/;
const NZ_GST = /^\d{8,9}$/;
const ISO_ALPHA2 = /^[A-Z]{2}$/;
const NON_ISO_COUNTRY_ALIASES = new Set(['UK', 'EL']);

const WEIGHTS_ABN = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];

function abnChecksumOk(digits) {
  const d = digits.split('').map(Number);
  d[0] -= 1;
  const sum = d.reduce((acc, n, i) => acc + n * WEIGHTS_ABN[i], 0);
  return sum % 89 === 0;
}

/** Uppercase and strip spaces, dots, dashes and slashes. */
function normalizeTaxId(raw) {
  return typeof raw === 'string' ? raw.toUpperCase().replace(/[\s.\-/]/g, '') : '';
}

/**
 * @param {string} raw
 * @param {string} [country] ISO-3166 alpha-2, needed for the prefix-less schemes (AU, NZ, IN, SG, CA)
 * @returns {{ valid: boolean, type?: string, id?: string, country?: string, reverseCharge?: boolean, reason?: string }}
 */
function validateTaxId(raw, country) {
  const id = normalizeTaxId(raw);
  if (!id) return { valid: false, reason: 'empty tax id' };
  const cc = typeof country === 'string' ? country.trim().toUpperCase() : '';
  const prefix = id.slice(0, 2);
  if (EU_VAT[prefix] && (!cc || cc === prefix || (prefix === 'EL' && cc === 'GR'))) {
    return EU_VAT[prefix].test(id)
      ? { valid: true, type: 'eu_vat', id, country: prefix === 'EL' ? 'GR' : prefix, reverseCharge: true }
      : { valid: false, reason: `not a valid ${prefix} VAT number format` };
  }
  if (prefix === 'GB' && (!cc || cc === 'GB')) {
    return GB_VAT.test(id)
      ? { valid: true, type: 'gb_vat', id, country: 'GB', reverseCharge: true }
      : { valid: false, reason: 'not a valid GB VAT number format' };
  }
  const digits = id.replace(/^ABN/, '');
  if (cc === 'AU') {
    return /^[1-9]\d{10}$/.test(digits) && abnChecksumOk(digits)
      ? { valid: true, type: 'au_abn', id: digits, country: 'AU', reverseCharge: false }
      : { valid: false, reason: 'not a valid ABN (11 digits, no leading 0, checksum)' };
  }
  const gst = { NZ: ['nz_gst', NZ_GST], IN: ['in_gst', GSTIN], SG: ['sg_gst', SG_GST], CA: ['ca_gst_hst', CA_GST_HST] }[cc];
  if (gst) {
    return gst[1].test(id)
      ? { valid: true, type: gst[0], id, country: cc, reverseCharge: false }
      : { valid: false, reason: `not a valid ${cc} GST number format` };
  }
  return { valid: false, reason: cc ? `unsupported tax id scheme for ${cc}` : 'country required for this tax id' };
}

/**
 * Note printed on the invoice. Reverse charge only when a valid EU or UK VAT id is present and the
 * customer is in a different country than the seller; otherwise null (a GST id is simply recorded).
 * @param {string} raw
 * @param {{ country?: string, sellerCountry?: string }} [ctx]
 * @returns {string | null}
 */
function reverseChargeNote(raw, ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const v = validateTaxId(raw, c.country);
  if (!v.valid || !v.reverseCharge) return null;
  const seller = typeof c.sellerCountry === 'string' ? c.sellerCountry.trim().toUpperCase() : '';
  // Require strict ISO-3166 alpha-2 seller country (reject 'UK'/'EL' aliases and invalid strings): never zero-rate VAT on a guess.
  if (!ISO_ALPHA2.test(seller) || NON_ISO_COUNTRY_ALIASES.has(seller) || seller === v.country) return null;
  return `Reverse charge: VAT to be accounted for by the recipient (customer VAT ID ${v.id}).`;
}

module.exports = { validateTaxId, reverseChargeNote, normalizeTaxId };
