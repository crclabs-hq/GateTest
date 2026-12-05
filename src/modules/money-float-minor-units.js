'use strict';

// The division by 100 is closed and handed to a string formatter in the same
// expression, `(price.unitAmount / 100).toFixed(2)`: the only thing that
// survives is text, so no float is stored or summed, whatever the operand is
// called (leerob/next-saas-starter pricing page, medusa line-item price).
// The divisor must be exactly 100 and the formatter must follow: `price / 2`
// and an unformatted `price / 100` assignment still fire.
// `rhs` is the source text right after the `/` operator, left-trimmed.
const FORMATTED_HUNDREDTH_RE = /^100\s*\)+\s*\.(?:toFixed\s*\(\s*2\s*\)|toLocaleString\s*\()/;

function isFormattedHundredth(rhs) {
  return FORMATTED_HUNDREDTH_RE.test(rhs);
}

module.exports = { isFormattedHundredth };
