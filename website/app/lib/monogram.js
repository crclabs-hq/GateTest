'use strict';

/**
 * A product's two-character badge, derived from its name — ONE definition.
 *
 * The footer badge for the platform product said "Ct" (a retired name) because
 * the letters were typed beside the name, so renaming the platform in
 * platform-config.js left the badge behind. Derive, never type: a single word
 * gives its first letter upper-cased plus its second lower-cased ("Tallrig" ->
 * "Ta"); several words give their initials.
 */
function monogram(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length > 1) return words.slice(0, 2).map((w) => w[0].toUpperCase()).join('');
  const w = words[0];
  return w[0].toUpperCase() + (w[1] ? w[1].toLowerCase() : '');
}

module.exports = { monogram };
