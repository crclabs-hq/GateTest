const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { validateTaxId, reverseChargeNote } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'tax-id.js'));

test('valid ids per scheme (positive controls)', () => {
  assert.deepStrictEqual(validateTaxId('DE 123456789').type, 'eu_vat');
  assert.strictEqual(validateTaxId('NL123456789B01').valid, true);
  assert.strictEqual(validateTaxId('GB123456789').type, 'gb_vat');
  assert.strictEqual(validateTaxId('51 824 753 556', 'AU').type, 'au_abn');
  assert.strictEqual(validateTaxId('27AAPFU0939F1ZV', 'IN').type, 'in_gst');
  assert.strictEqual(validateTaxId('123456789RT0001', 'CA').type, 'ca_gst_hst');
  assert.strictEqual(validateTaxId('49091850', 'NZ').type, 'nz_gst');
  assert.strictEqual(validateTaxId('M12345678X', 'SG').type, 'sg_gst');
});

test('invalid ids are rejected with a reason (control pair)', () => {
  assert.strictEqual(validateTaxId('DE12345').valid, false);
  assert.strictEqual(validateTaxId('51 824 753 557', 'AU').valid, false, 'ABN checksum');
  assert.strictEqual(validateTaxId('', 'AU').valid, false);
  assert.strictEqual(validateTaxId('123456789').valid, false);
  assert.match(validateTaxId('123456789').reason, /country required/);
  assert.strictEqual(validateTaxId('DE123456789', 'FR').valid, false, 'prefix must match country');
  assert.strictEqual(validateTaxId('123', 'BR').valid, false);
  assert.strictEqual(validateTaxId(null).valid, false);
});

test('reverse-charge note only for cross-border EU/UK VAT', () => {
  assert.match(reverseChargeNote('DE123456789', { sellerCountry: 'NZ' }), /Reverse charge/);
  assert.match(reverseChargeNote('DE123456789', { sellerCountry: 'NZ' }), /DE123456789/);
  assert.strictEqual(reverseChargeNote('DE123456789'), null, 'unknown seller country fails closed');
  assert.strictEqual(reverseChargeNote('DE123456789', { sellerCountry: 'DE' }), null, 'domestic');
  assert.strictEqual(reverseChargeNote('DE12', { sellerCountry: 'NZ' }), null, 'invalid id');
  assert.strictEqual(reverseChargeNote('51824753556', { country: 'AU', sellerCountry: 'NZ' }), null, 'GST is not reverse charge');
});
