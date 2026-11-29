'use strict';

/**
 * Does the stylesheet DECLARE motion? The substring test (`includes('animation')`)
 * fired on a comment, a custom-property name, `animation: none` and
 * `transition: none`, none of which moves anything. Motion is an
 * `animation`/`transition` declaration (shorthand or `-name`/`-duration`/
 * `-property`) whose value is not none/0s/inherit/initial/unset, in code
 * (comments stripped).
 */
function cssHasMotion(content) {
  const code = content.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /(?:^|[;{\s])(?:-webkit-|-moz-)?(animation|transition)(?:-(?:name|duration|property))?\s*:\s*([^;}\n]+)/gi;
  if (/@apply\b[^;}]*\b(?:transition|animate-)/.test(code)) return true;
  let m;
  while ((m = re.exec(code)) !== null) {
    const v = m[2].trim().toLowerCase().replace(/\s*!important$/, '');
    if (/^(?:none|0|0s|0ms|inherit|initial|unset|revert)(?:\s*,\s*(?:none|0s?|0ms))*$/.test(v)) continue;
    return true;
  }
  return false;
}

module.exports = { cssHasMotion };
