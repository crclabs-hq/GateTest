'use strict';

/**
 * Measured AI-slop design signal analyzer (GT-F.134, Research C1).
 * Standalone, zero-dependency, advisory-only JSX/HTML/Tailwind analyzer.
 * Every finding carries `severity: 'warning'` and `standing: 'advisory'` per Doctrine 16.
 */

const { stripStringsAndComments } = require('./source-strip');

const SLOP_DESIGN_RULES = Object.freeze([
  'slop:badge-above-h1', 'slop:icon-on-top-card-grid', 'slop:coloured-card-accent-border',
  'slop:all-caps-label', 'slop:lone-serif-italic-hero', 'slop:purple-glow', 'slop:glassmorphism',
]);

const RE = {
  classAttr: /(?<![\w$-])(?:className|class)\s*=\s*/,
  literal: /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g,
  roleAlert: /\brole\s*=\s*["'{`]*\s*(?:alert|status)\b/i,
  pillRounded: /(?<![\w-])rounded-full(?![\w-])/,
  pillSmall: /(?<![\w-])(?:uppercase|text-xs|text-2xs|text-sm|text-\[1[0-3]px\])(?![\w-])/,
  pillChrome: /(?<![\w-])(?:uppercase|inline-flex|inline-block|px-|py-|border|bg-|tracking-)/,
  badgeBeforeH1: /<(span|div|p|a|Badge)\b([^>]*)>([\s\S]{1,220}?)<\/\1>(?:\s|\{\s*\})*$/,
  boundaryBeforeH1: /<\/(?:nav|header|aside|form|ul|ol|table)\s*>|<img\b|<button\b/i,
  grid3Plus: /(?:^|[\s:])grid-cols-[3-9](?![\w-])/,
  iconRound: /(?<![\w-])rounded-(?:lg|xl|2xl|full)(?![\w-])/,
  iconW: /(?<![\w-])w-(?:8|9|10|11|12|14)(?![\w-])/,
  iconH: /(?<![\w-])h-(?:8|9|10|11|12|14)(?![\w-])/,
  iconSize: /(?<![\w-])size-(?:8|9|10|11|12|14)(?![\w-])/,
  iconFlex: /(?<![\w-])(?:inline-)?flex(?![\w-])/,
  flexCol: /(?<![\w-])flex-col(?:-reverse)?(?![\w-])/,
  iconPad: /(?<![\w-])p-(?:2|2\.5|3)(?![\w-])/,
  accentSide: /(?<![\w-])border-[lt]-(?:4|8)(?![\w-])/,
  accentColor: /(?<![\w-])border-(?:[lt]-)?(?:purple|violet|indigo|blue|sky|cyan|teal|emerald|green|lime|yellow|amber|orange|red|rose|pink|fuchsia)-(?:400|500|600)(?![\w-])/,
  uppercase: /(?<![\w-])uppercase(?![\w-])/,
  wideTracking: /(?<![\w-])(?:tracking-widest|tracking-\[(?:0?\.(?:1[5-9]|[2-9]\d*)(?:em|rem)|[2-9](?:\.\d+)?px)\])(?![\w-])/,
  h1Block: /<h1\b([^>]*)>([\s\S]*?)<\/h1>/gi,
  accentInline: /<(span|em|i)\b([^>]*)>([\s\S]*?)<\/\1>/gi,
  fontSerif: /(?<![\w-])font-serif(?![\w-])/,
  italic: /(?<![\w-])italic(?![\w-])/,
  purpleFrom: /(?<![\w-])from-(?:purple|violet|indigo|fuchsia)-[3-7]00(?:\/\d+)?(?![\w-])/,
  gradDir: /(?<![\w-])bg-(?:gradient|linear)-to-[a-z]+(?![\w-])/,
  purpleStop: /(?<![\w-])(?:via|to)-(?:purple|violet|indigo|fuchsia)-[3-7]00(?:\/\d+)?(?![\w-])/,
  purpleBg: /(?<![\w-])bg-(?:purple|violet|indigo|fuchsia)-[3-7]00(?:\/\d+)?(?![\w-])/,
  bigBlur: /(?<![\w-])blur-(?:xl|2xl|3xl|\[\d+px\])(?![\w-])/,
  purpleShadow: /(?<![\w-])shadow-(?:purple|violet|indigo|fuchsia)-[3-7]00(?:\/\d+)?(?![\w-])/,
  backdropBlur: /(?<![\w-])backdrop-blur(?:-(?:xs|sm|md|lg|xl|2xl|3xl|\[[^\]]+\]))?(?![\w-])/,
  backdropNone: /(?<![\w-])backdrop-blur-none(?![\w-])/,
  translucentBg: /(?<![\w-])bg-[a-z0-9-]+\/(?:[1-8]?\d|90)(?![\w-])/,
  translucentBorder: /(?<![\w-])border-[a-z0-9-]+\/(?:[1-5]?\d)(?![\w-])/,
};

const keepLines = (text) => text.replace(/[^\n\r]/g, ' ');
const makeFinding = (rule, line, message) => ({ rule, line, severity: 'warning', standing: 'advisory', message });
const maskMarkupSource = (source) => stripStringsAndComments(source.replace(/<!--[\s\S]*?-->/g, keepLines));

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineAt(starts, offset) {
  let lo = 0; let hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
  return lo + 1;
}

function scanBalanced(masked, start, targetCh, limit) {
  let depth = 0;
  const end = Math.min(masked.length, start + limit);
  for (let i = start; i < end; i += 1) {
    const ch = masked[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (targetCh === '}' && depth === 0) return i;
      if (depth < 0) depth = 0;
    } else if (ch === targetCh && depth === 0) return i;
  }
  return -1;
}

function scanOpeningTags(masked) {
  const tags = [];
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] !== '<' || !/[A-Za-z]/.test(masked[i + 1] || '')) continue;
    const m = /^<([A-Za-z][\w.:-]*)/.exec(masked.slice(i, i + 80));
    if (!m) continue;
    const attrsStart = i + m[0].length;
    const nextCh = masked[attrsStart] || '';
    if (nextCh && !/[\s/>]/.test(nextCh)) continue;
    const closeIdx = scanBalanced(masked, attrsStart, '>', 4000);
    if (closeIdx < 0) continue;
    const selfClosing = masked[closeIdx - 1] === '/';
    tags.push({ tagName: m[1], tagStart: i, tagEnd: closeIdx + 1, attrsStart, attrsEnd: selfClosing ? closeIdx - 1 : closeIdx, selfClosing });
    i = closeIdx;
  }
  return tags;
}

function extractClassesAt(raw, masked, start, end) {
  const rawAttrs = raw.slice(start, end);
  const maskedAttrs = masked.slice(start, end);
  const m = RE.classAttr.exec(maskedAttrs);
  if (!m) return '';
  const valStart = m.index + m[0].length;
  const ch = maskedAttrs[valStart];
  if (ch === '"' || ch === "'") { const q = maskedAttrs.indexOf(ch, valStart + 1); return q < 0 ? '' : rawAttrs.slice(valStart + 1, q); }
  if (ch !== '{') return '';
  const close = scanBalanced(maskedAttrs, valStart, '}', 2000);
  if (close < 0) return '';
  const innerRaw = rawAttrs.slice(valStart + 1, close);
  const innerMask = maskedAttrs.slice(valStart + 1, close);
  const parts = [];
  RE.literal.lastIndex = 0;
  for (let lit = RE.literal.exec(innerMask); lit; lit = RE.literal.exec(innerMask)) parts.push(innerRaw.slice(lit.index + 1, lit.index + lit[0].length - 1).replace(/\$\{[^}]*\}/g, ' '));
  return parts.join(' ');
}

function findMatchingElementEnd(masked, tag) {
  if (tag.selfClosing) return tag.tagEnd;
  const target = tag.tagName.toLowerCase();
  const limit = Math.min(masked.length, tag.tagEnd + 16000);
  let depth = 1;
  for (let i = tag.tagEnd; i < limit; i += 1) {
    if (masked[i] !== '<') continue;
    const closing = masked[i + 1] === '/';
    const m = /^([A-Za-z][\w.:-]*)(?=[\s/>])/.exec(masked.slice(i + (closing ? 2 : 1), i + 40));
    if (!m || m[1].toLowerCase() !== target) continue;
    if (closing) {
      depth -= 1;
      if (depth === 0) { const gt = masked.indexOf('>', i); return gt < 0 ? limit : gt + 1; }
    } else {
      const gt = scanBalanced(masked, i + 1 + m[1].length, '>', 4000);
      if (gt > 0 && masked[gt - 1] !== '/') depth += 1;
    }
  }
  return -1;
}

function isIconBoxClasses(classes) {
  if (!classes || !RE.iconRound.test(classes)) return false;
  const hasSquare = (RE.iconW.test(classes) && RE.iconH.test(classes)) || RE.iconSize.test(classes);
  return hasSquare || (RE.iconFlex.test(classes) && RE.iconPad.test(classes));
}

function isHorizontalFlexClasses(classes) {
  return Boolean(classes && RE.iconFlex.test(classes) && !RE.flexCol.test(classes));
}

function isInHorizontalFlexRow(bodyRaw, bodyMask, bodyTags, endCache, innerIdx, headingPos) {
  const innerStart = bodyTags[innerIdx].tagStart;
  for (let j = innerIdx - 1; j >= 0; j -= 1) {
    const cand = bodyTags[j];
    if (cand.selfClosing || cand.tagStart >= innerStart) continue;
    let end = endCache[j];
    if (end === undefined) {
      end = findMatchingElementEnd(bodyMask, cand);
      endCache[j] = end;
    }
    if (end > headingPos) {
      return isHorizontalFlexClasses(extractClassesAt(bodyRaw, bodyMask, cand.attrsStart, cand.attrsEnd));
    }
  }
  return false;
}

function detectBadgeAboveH1(source, masked, tags, starts) {
  const findings = [];
  for (const tag of tags) {
    if (tag.tagName.toLowerCase() !== 'h1') continue;
    const winStart = Math.max(0, tag.tagStart - 600);
    const badge = RE.badgeBeforeH1.exec(masked.slice(winStart, tag.tagStart));
    if (!badge || RE.boundaryBeforeH1.test(badge[3])) continue;
    const attrsStart = winStart + badge.index + 1 + badge[1].length;
    const cls = extractClassesAt(source, masked, attrsStart, attrsStart + badge[2].length);
    if (!RE.pillRounded.test(cls) || !RE.pillSmall.test(cls) || !RE.pillChrome.test(cls)) continue;
    const textOnly = badge[3].replace(/\{\s*\}/g, '').replace(/<[^>]*>/g, '').trim();
    if (!textOnly || textOnly.length > 90) continue;
    findings.push(makeFinding('slop:badge-above-h1', lineAt(starts, winStart + badge.index),
      `Pill badge <${badge[1]}> immediately precedes <h1> in hero section`));
  }
  return findings;
}

function detectIconOnTopCardGrid(source, masked, tags, starts) {
  const findings = [];
  for (const tag of tags) {
    const name = tag.tagName.toLowerCase();
    if (name !== 'div' && name !== 'ul' && name !== 'section') continue;
    if (!RE.grid3Plus.test(extractClassesAt(source, masked, tag.attrsStart, tag.attrsEnd))) continue;
    const closeEnd = findMatchingElementEnd(masked, tag);
    if (closeEnd < 0) continue;
    const bodyMask = masked.slice(tag.tagEnd, closeEnd);
    const bodyRaw = source.slice(tag.tagEnd, closeEnd);
    const bodyTags = scanOpeningTags(bodyMask);
    const endCache = new Array(bodyTags.length);
    let pairs = 0;
    for (let i = 0; i < bodyTags.length; i += 1) {
      const inner = bodyTags[i];
      const innerName = inner.tagName.toLowerCase();
      if (innerName !== 'div' && innerName !== 'span') continue;
      if (!isIconBoxClasses(extractClassesAt(bodyRaw, bodyMask, inner.attrsStart, inner.attrsEnd))) continue;
      const after = bodyMask.slice(inner.tagEnd, inner.tagEnd + 450).split(/<\/(?:article|li)\s*>/i)[0];
      const hMatch = /<h[34]\b/i.exec(after);
      if (!hMatch) continue;
      if (isInHorizontalFlexRow(bodyRaw, bodyMask, bodyTags, endCache, i, inner.tagEnd + hMatch.index)) continue;
      pairs += 1;
    }
    const isMapped = /\.map\s*\(/.test(bodyMask);
    if (pairs >= 3 || (isMapped && pairs >= 1)) {
      findings.push(makeFinding('slop:icon-on-top-card-grid', lineAt(starts, tag.tagStart),
        `3+ column card grid repeats icon-box-above-heading cards (${isMapped ? 'mapped' : `${pairs} cards`})`));
    }
  }
  return findings;
}

function detectLoneSerifItalicHero(source, masked, starts) {
  const findings = [];
  RE.h1Block.lastIndex = 0;
  for (let m = RE.h1Block.exec(masked); m; m = RE.h1Block.exec(masked)) {
    const h1AttrsStart = m.index + 3;
    if (RE.fontSerif.test(extractClassesAt(source, masked, h1AttrsStart, h1AttrsStart + m[1].length))) continue;
    const h1BodyStart = h1AttrsStart + m[1].length + 1;
    const accents = [];
    RE.accentInline.lastIndex = 0;
    for (let a = RE.accentInline.exec(m[2]); a; a = RE.accentInline.exec(m[2])) {
      const aAttrsStart = h1BodyStart + a.index + 1 + a[1].length;
      const cls = extractClassesAt(source, masked, aAttrsStart, aAttrsStart + a[2].length);
      if (RE.fontSerif.test(cls) && (RE.italic.test(cls) || a[1].toLowerCase() !== 'span')) accents.push(a);
    }
    if (accents.length !== 1 || !m[2].replace(accents[0][0], '').replace(/<[^>]*>/g, '').trim()) continue;
    findings.push(makeFinding('slop:lone-serif-italic-hero', lineAt(starts, h1BodyStart + accents[0].index),
      'Sans-serif <h1> uses a lone font-serif italic inline accent'));
  }
  return findings;
}

function detectClassLevelSignals(source, masked, tags, starts) {
  const findings = [];
  for (const tag of tags) {
    const cls = extractClassesAt(source, masked, tag.attrsStart, tag.attrsEnd);
    if (!cls) continue;
    const line = lineAt(starts, tag.tagStart);
    const hasAlert = /\brole\s*=/.test(masked.slice(tag.attrsStart, tag.attrsEnd))
      && RE.roleAlert.test(source.slice(tag.attrsStart, tag.attrsEnd));
    if (!hasAlert && RE.accentSide.test(cls) && RE.accentColor.test(cls)) findings.push(makeFinding('slop:coloured-card-accent-border', line, 'Card uses thick coloured left/top accent border'));
    if (RE.uppercase.test(cls) && RE.wideTracking.test(cls)) findings.push(makeFinding('slop:all-caps-label', line, 'Micro-label pairs uppercase with wide letter-spacing'));
    if (RE.purpleFrom.test(cls) || (RE.gradDir.test(cls) && RE.purpleStop.test(cls))
      || (RE.purpleBg.test(cls) && RE.bigBlur.test(cls)) || RE.purpleShadow.test(cls)) {
      findings.push(makeFinding('slop:purple-glow', line, 'Element uses AI-default purple/violet/indigo gradient or blur glow'));
    }
    if (RE.backdropBlur.test(cls) && !RE.backdropNone.test(cls) && RE.translucentBg.test(cls) && RE.translucentBorder.test(cls)) {
      findings.push(makeFinding('slop:glassmorphism', line, 'Element stacks backdrop-blur with translucent background and border'));
    }
  }
  return findings;
}

function analyzeSlopDesignSignals(source, options = {}) {
  if (typeof source !== 'string') return { status: 'not_checked', checked: false, reason: 'input is not a string', findings: [] };
  if (source.trim().length === 0) return { status: 'not_checked', checked: false, reason: 'input is empty', findings: [] };
  const masked = maskMarkupSource(source);
  const starts = buildLineStarts(source);
  const tags = scanOpeningTags(masked);
  const allowed = Array.isArray(options.rules) ? new Set(options.rules) : null;
  const raw = [
    ...detectBadgeAboveH1(source, masked, tags, starts),
    ...detectIconOnTopCardGrid(source, masked, tags, starts),
    ...detectLoneSerifItalicHero(source, masked, starts),
    ...detectClassLevelSignals(source, masked, tags, starts),
  ];
  const findings = (allowed ? raw.filter((f) => allowed.has(f.rule)) : raw)
    .sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  const ruleCounts = Object.fromEntries(SLOP_DESIGN_RULES.map((r) => [r, 0]));
  for (const f of findings) ruleCounts[f.rule] += 1;
  return { status: 'checked', checked: true, findings, ruleCounts };
}

module.exports = { analyzeSlopDesignSignals, SLOP_DESIGN_RULES };
