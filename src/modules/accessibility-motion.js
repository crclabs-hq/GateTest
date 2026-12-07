'use strict';

const REDUCED_MOTION_HOOKS = new Set(['useReducedMotion', 'usePrefersReducedMotion']);
const REDUCED_MOTION_PACKAGES = new Set([
  'framer-motion', 'motion/react', 'react-spring', '@react-spring/web', '@react-spring/core', '@mantine/hooks',
]);
const REDUCED_MOTION_WRAPPER_RE = /^use(?:[A-Za-z0-9_]*ReducedMotion|[A-Za-z0-9_]*Motion(?:Safe|Guard|Preference|Pref|Config))$/;
const MEDIA_QUERY_CALL_RE = /(?<![\w$])(?:matchMedia|useMediaQuery)\s*\(\s*(['"`])[^'"`]*prefers-reduced-motion/g;

function staticModuleEdges(raw, masked, keyword = 'import') {
  const out = [];
  const clauseRe = new RegExp(`${keyword}\\s+(?!type\\b)([^;'"]{1,600}?)\\s+from\\s*(['"])`, 'y');
  for (const tok of masked.matchAll(new RegExp(`(?<![\\w$.])${keyword}\\b`, 'g'))) {
    clauseRe.lastIndex = tok.index;
    const m = clauseRe.exec(masked);
    if (!m) continue;
    const open = tok.index + m[0].length - 1;
    const close = masked.indexOf(m[2], open + 1);
    if (close >= 0 && close - open <= 200) out.push({ clause: m[1], spec: raw.slice(open + 1, close) });
  }
  return out;
}

// GT-F.263 / KI 201: prove a repo hook file guards reduced motion via matchMedia/useMediaQuery
// or by importing+invoking / re-exporting a known reduced-motion package hook.
function fileProvesReducedMotion(raw, masked) {
  if ([...raw.matchAll(MEDIA_QUERY_CALL_RE)].some((m) => masked.slice(m.index, m.index + 3) === raw.slice(m.index, m.index + 3))) return true;
  for (const exp of staticModuleEdges(raw, masked, 'export')) {
    if (!REDUCED_MOTION_PACKAGES.has(exp.spec)) continue;
    for (const sp of ((/\{([^}]*)\}/.exec(exp.clause) || ['', ''])[1]).split(',')) {
      const p = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(sp);
      if (p && REDUCED_MOTION_HOOKS.has(p[1])) return true;
    }
  }
  for (const imp of staticModuleEdges(raw, masked, 'import')) {
    if (!REDUCED_MOTION_PACKAGES.has(imp.spec)) continue;
    for (const sp of ((/\{([^}]*)\}/.exec(imp.clause) || ['', ''])[1]).split(',')) {
      const p = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(sp);
      if (p && REDUCED_MOTION_HOOKS.has(p[1]) && new RegExp(`(?<![\\w$.])${(p[2] || p[1]).replace(/\$/g, '\\$')}\\s*(?:<[^>()]*>)?\\s*\\(`).test(masked)) return true;
    }
    const ns = /\*\s+as\s+(\w+)/.exec(imp.clause);
    if (ns && [...REDUCED_MOTION_HOOKS].some((h) => new RegExp(`(?<![\\w$.])${ns[1].replace(/\$/g, '\\$')}\\s*\\.\\s*${h}\\s*(?:<[^>()]*>)?\\s*\\(`).test(masked))) return true;
  }
  return false;
}

const isReducedMotionHookName = (name, isRepoWrapper = false) =>
  REDUCED_MOTION_HOOKS.has(name) || (isRepoWrapper && REDUCED_MOTION_WRAPPER_RE.test(name));

function cssHasMotion(content) {
  const code = content.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /(?:^|[;{\s])(?:-webkit-|-moz-)?(animation|transition)(?:-(?:name|duration|property))?\s*:\s*([^;}\n]+)/gi;
  if (/@apply\b[^;}]*\b(?:transition|animate-)/.test(code)) return true;
  let m;
  while ((m = re.exec(code)) !== null) {
    const v = m[2].trim().toLowerCase().replace(/\s*!important$/, '');
    if (!/^(?:none|0|0s|0ms|inherit|initial|unset|revert)(?:\s*,\s*(?:none|0s?|0ms))*$/.test(v)) return true;
  }
  return false;
}

module.exports = { cssHasMotion, REDUCED_MOTION_HOOKS, REDUCED_MOTION_PACKAGES, staticModuleEdges, fileProvesReducedMotion, isReducedMotionHookName };
