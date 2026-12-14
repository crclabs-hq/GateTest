const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { validateTaxId, reverseChargeNote } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'tax-id.js'));

test('valid ids per scheme (positive controls)', () => {
  assert.deepStrictEqual(validateTaxId('DE 123456789').type, 'eu_vat');
  assert.strictEqual(validateTaxId('NL123456789B01').valid, true);
  assert.strictEqual(validateTaxId('GB123456789').type, 'gb_vat');
  assert.strictEqual(validateTaxId('51 824 753 556', 'AU').type, 'au_abn');
  assert.strictEqual(validateTaxId('51 824 753 556', ' au ').type, 'au_abn');
  assert.strictEqual(validateTaxId('27AAPFU0939F1ZV', 'IN').type, 'in_gst');
  assert.strictEqual(validateTaxId('123456789RT0001', 'CA').type, 'ca_gst_hst');
  assert.strictEqual(validateTaxId('49091850', 'NZ').type, 'nz_gst');
  assert.strictEqual(validateTaxId('M12345678X', 'SG').type, 'sg_gst');
});

test('invalid ids are rejected with a reason (control pair)', () => {
  assert.strictEqual(validateTaxId('DE12345').valid, false);
  assert.strictEqual(validateTaxId('51 824 753 557', 'AU').valid, false, 'ABN checksum');
  assert.strictEqual(validateTaxId('00000090000', 'AU').valid, false, 'ABN cannot start with 0');
  assert.strictEqual(validateTaxId('ABN 00 000 090 000', 'AU').valid, false, 'ABN prefix + leading 0');
  assert.strictEqual(validateTaxId('', 'AU').valid, false);
  assert.strictEqual(validateTaxId('123456789').valid, false);
  assert.match(validateTaxId('123456789').reason, /country required/);
  assert.strictEqual(validateTaxId('DE123456789', 'FR').valid, false, 'prefix must match country');
  assert.strictEqual(validateTaxId('123', 'BR').valid, false);
  assert.strictEqual(validateTaxId(null).valid, false);
});

test('reverse-charge note only for cross-border EU/UK VAT', () => {
  assert.match(reverseChargeNote('DE123456789', { sellerCountry: 'NZ' }), /Reverse charge/);
  assert.match(reverseChargeNote('DE123456789', { sellerCountry: ' nz ' }), /Reverse charge/);
  assert.match(reverseChargeNote('DE123456789', { sellerCountry: 'NZ' }), /DE123456789/);
  assert.strictEqual(reverseChargeNote('DE123456789'), null, 'unknown seller country fails closed');
  assert.strictEqual(reverseChargeNote('DE123456789', null), null, 'null ctx fails closed');
  assert.strictEqual(reverseChargeNote('DE123456789', 'NZ'), null, 'non-object ctx fails closed');
  assert.strictEqual(reverseChargeNote('GB123456789', { sellerCountry: 'UK' }), null, 'non-ISO UK alias never falsely reverse-charges GB');
  assert.strictEqual(reverseChargeNote('EL123456789', { sellerCountry: 'EL' }), null, 'non-ISO EL alias never falsely reverse-charges GR');
  for (const badSeller of ['', '   ', 'N', 'NEW ZEALAND', '12', 'NZ1']) {
    assert.strictEqual(reverseChargeNote('DE123456789', { sellerCountry: badSeller }), null, `invalid sellerCountry ${JSON.stringify(badSeller)}`);
  }
  assert.strictEqual(reverseChargeNote('DE123456789', { sellerCountry: 'DE' }), null, 'domestic');
  assert.strictEqual(reverseChargeNote('DE12', { sellerCountry: 'NZ' }), null, 'invalid id');
  assert.strictEqual(reverseChargeNote('51824753556', { country: 'AU', sellerCountry: 'NZ' }), null, 'GST is not reverse charge');
});
