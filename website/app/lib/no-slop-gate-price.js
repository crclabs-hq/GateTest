'use strict';
/**
 * The No-Slop Gate's price: ONE definition (ADR-011, Craig 2026-11-04: $49/mo
 * per org). Every surface that states it imports this; a second literal is a
 * bug (Doctrine #4). Changing it is Boss Rule 3.
 */
const NO_SLOP_GATE_USD_PER_MONTH = 49;

module.exports = { NO_SLOP_GATE_USD_PER_MONTH };
