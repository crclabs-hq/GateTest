'use strict';
/**
 * The account catalog's view model (GT-C.8). Pure: every price, name, interval and sale mode is read
 * from the one catalog (product-catalog.ts); nothing here types a price. A SKU is `cart` (addable),
 * `contact`, `waitlist` or `elsewhere` (sold through checkout, but not as a cart line).
 */
const { packsForSku } = require('./account-entitlements-fulfilment');
const { CART_KINDS_LIST } = require('./pack-checkout');

const CATEGORIES = [
  { id: 'audits', title: 'One-time audits', kinds: ['audit'] },
  { id: 'packs', title: 'Packs and suites', kinds: ['pack-suite', 'ma-pack', 'ma-bundle'] },
  { id: 'addons', title: 'Add-on subscriptions', kinds: ['addon-subscription'] },
  { id: 'plans', title: 'Organisation plans', kinds: ['org-subscription', 'appliance'] },
];

function stateOf(s) {
  if (s.sale === 'contact') return 'contact';
  if (s.sale === 'waitlist') return 'waitlist';
  return CART_KINDS_LIST.includes(s.kind) ? 'cart' : 'elsewhere';
}

/** @returns {Array<{ id: string, title: string, items: Array<{ id: string, name: string, priceLine: string, interval: 'month' | 'year' | null, includes: string[], state: 'cart' | 'contact' | 'waitlist' | 'elsewhere', owned: boolean }> }>} only categories that hold SKUs */
function buildCatalogView({ catalog = require('./product-catalog.ts'), activePacks = [] } = {}) {
  return CATEGORIES.map((c) => ({
    id: c.id,
    title: c.title,
    items: catalog.ALL_SKUS.filter((s) => c.kinds.includes(s.kind)).map((s) => {
      const packs = packsForSku(s.id, catalog) || [];
      return {
        id: s.id, name: s.name, priceLine: catalog.priceLine(s), interval: s.interval, includes: s.includes,
        state: stateOf(s), owned: packs.length > 0 && packs.every((p) => activePacks.includes(p)),
      };
    }),
  })).filter((c) => c.items.length);
}

module.exports = { buildCatalogView, CATEGORIES };
