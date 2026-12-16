'use strict';
/** The full-report price a paywall block shows, from the one product catalog (never a typed number: $29 and $19 were shown for a $39 product). */
const paywallPriceUsd = (skuId) => require('./product-catalog.ts').sku(skuId).priceCents / 100;
module.exports = { paywallPriceUsd };
