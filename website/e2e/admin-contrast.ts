import hue from "../app/lib/admin-hue.js";

// Contrast half of the admin walk (website/e2e/admin-tokens.spec.ts).
//
// Reviewer, PR #991: the hue walk judged hue, not contrast, so a primary
// button whose inline background beat the ink rule rendered #000 on #111827
// (1.18:1) in Black and the walk stayed green. Every enabled control with a
// label is measured here: its label colour against the background actually
// behind it (every ancestor layer composited down to the canvas), judged with
// the WCAG ratio from website/app/lib/admin-hue.js — the one definition.
//
// Glossy buttons (DESIGN.md, 2026-11-16) paint a vertical gradient, and a
// label sits in one band of it, not on every stop: the lacquered blue's pale
// top stop is 2.4:1 under white, but no label ever sits there. A single
// vertical linear-gradient is therefore judged at the stops the label's own
// glyph band spans (its top edge, its centre, its bottom edge), interpolated.
// Stop positions are read as the CSS computed value prints them: a percentage,
// or a length (`0px`) that is a fraction of the box height. Any
// other gradient (an angle, a radial, two layers) keeps the old rule: every
// colour stop is a ground the label must read on.

/** One labelled control as painted: label and composited ground, sRGB 0..255. */
export type ControlSample = {
  element: string;
  fg: [number, number, number];
  /** Every ground behind the label: the solid fill, or each gradient stop over it. */
  grounds: Array<[number, number, number]>;
  large: boolean;
  /** A url() image sits behind the label: the ratio cannot be told. */
  image: boolean;
};

/** The controls a reader must be able to read. Disabled ones are exempt (WCAG 1.4.3). */
export const CONTROL_SELECTOR =
  'button, [role="button"], [role="tab"], [role="radio"], a.btn-primary, a.gt-admin-btn, input[type="submit"]';

/** Runs in the page. Serialised by Playwright, so it must be self-contained. */
export function walkControlContrast(selector: string): ControlSample[] {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const rgba = (raw: string): [number, number, number, number] | null => {
    if (!raw || raw === "transparent") return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000";
    ctx.fillStyle = raw;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return a === 0 ? null : [r, g, b, a / 255];
  };
  const over = (top: [number, number, number, number], under: [number, number, number]): [number, number, number] =>
    [0, 1, 2].map((i) => Math.round(top[i] * top[3] + under[i] * (1 - top[3]))) as [number, number, number];

  type RGBA = [number, number, number, number];
  // The colours of a single vertical linear-gradient at the fractions the label spans; null for any other image.
  const stopsUnderLabel = (bi: string, ts: number[], height: number): RGBA[] | null => {
    const m = /^linear-gradient\((.*)\)$/.exec(bi);
    if (!m || /\)\s*,\s*(?:repeating-)?(?:linear|radial|conic)-gradient\(/.test(bi)) return null;
    const args: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < m[1].length; i++) {
      const ch = m[1][i];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "," && depth === 0) {
        args.push(m[1].slice(start, i).trim());
        start = i + 1;
      }
    }
    args.push(m[1].slice(start).trim());
    if (/^(?:to |[-\d.]+(?:deg|turn|rad|grad))/.test(args[0])) {
      if (!/^(?:to bottom|180deg)$/.test(args[0])) return null;
      args.shift();
    }
    const stops = args.map((a) => {
      // Chrome prints a first stop written `0` as `0px`: a length is a fraction of the box height.
      const pos = /\s(-?[\d.]+)(%|px)$/.exec(a);
      const colour = rgba(pos ? a.slice(0, a.length - pos[0].length) : a);
      const at = !pos ? NaN : pos[2] === "%" ? parseFloat(pos[1]) / 100 : height > 0 ? parseFloat(pos[1]) / height : NaN;
      return { colour, at };
    });
    if (stops.length < 2 || stops.some((x) => !x.colour)) return null;
    if (Number.isNaN(stops[0].at)) stops[0].at = 0;
    if (Number.isNaN(stops[stops.length - 1].at)) stops[stops.length - 1].at = 1;
    // A colour with no position is spread between its positioned neighbours.
    for (let i = 1; i < stops.length - 1; i++) {
      if (!Number.isNaN(stops[i].at)) continue;
      let j = i;
      while (Number.isNaN(stops[j].at)) j++;
      const lo = stops[i - 1].at;
      const step = (stops[j].at - lo) / (j - i + 1);
      for (let k = i; k < j; k++) stops[k].at = lo + step * (k - i + 1);
    }
    return ts.map((t) => {
      const x = Math.min(1, Math.max(0, t));
      const hi = stops.findIndex((st) => st.at >= x);
      if (hi === -1) return stops[stops.length - 1].colour as RGBA;
      if (hi === 0) return stops[0].colour as RGBA;
      const a = stops[hi - 1];
      const b = stops[hi];
      const f = b.at === a.at ? 1 : (x - a.at) / (b.at - a.at);
      return [0, 1, 2, 3].map((i) => (a.colour as RGBA)[i] + ((b.colour as RGBA)[i] - (a.colour as RGBA)[i]) * f) as RGBA;
    });
  };

  const COLOR_TOKEN = /(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)|#[0-9a-f]{3,8}\b/gi;
  const out: ControlSample[] = [];
  for (const el of document.querySelectorAll(selector)) {
    if (el.getClientRects().length === 0) continue;
    if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") continue;
    // The label's own colour: the element holding the first visible text.
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let label: Element | null = null;
    let textNode: Node | null = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if ((n.textContent || "").trim() && n.parentElement && n.parentElement.getClientRects().length) {
        label = n.parentElement;
        textNode = n;
        break;
      }
    }
    if (el instanceof HTMLInputElement && el.value.trim()) label = el;
    if (!label) continue;
    const ls = getComputedStyle(label);
    if (ls.visibility === "hidden" || ls.opacity === "0") continue;

    // Layers from the label outward; a gradient contributes each colour stop
    // (the label must read on the worst one), a url() image cannot be told.
    const layers: Array<Array<[number, number, number, number]>> = [];
    let image = false;
    for (let n: Element | null = label; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      const bi = s.backgroundImage || "none";
      if (bi.includes("url(")) image = true;
      // The band the glyphs occupy (the text's own rects), not the label element's box: a
      // button's padding is not under the text, so its pale top edge is not judged.
      let lr = label.getBoundingClientRect();
      if (textNode) {
        const range = document.createRange();
        range.selectNodeContents(textNode);
        const tr = range.getBoundingClientRect();
        if (tr.height > 0) lr = tr;
      }
      const nr = n.getBoundingClientRect();
      const span = nr.height > 0 ? [(lr.top - nr.top) / nr.height, (lr.top + lr.height / 2 - nr.top) / nr.height, (lr.bottom - nr.top) / nr.height] : [0.5];
      const stops =
        bi === "none"
          ? []
          : stopsUnderLabel(bi, span, nr.height) || (bi.match(COLOR_TOKEN) || []).map(rgba).filter((c): c is [number, number, number, number] => !!c);
      if (stops.length) layers.push(stops);
      const c = rgba(s.backgroundColor);
      if (c) layers.push([c]);
      if ((c && c[3] === 1) || (stops.length && stops.every((st) => st[3] === 1))) break;
    }
    let grounds: Array<[number, number, number]> = [[255, 255, 255]];
    for (const layer of layers.reverse()) grounds = layer.flatMap((top) => grounds.map((g) => over(top, g)));
    const fgc = rgba(ls.color) || [0, 0, 0, 1];
    const size = parseFloat(ls.fontSize);
    const bold = parseInt(ls.fontWeight, 10) >= 700;
    const text = (el.textContent || (el as HTMLInputElement).value || "").trim().replace(/\s+/g, " ").slice(0, 32);
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
    out.push({
      element: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${cls ? `.${cls}` : ""} "${text}"`,
      fg: over(fgc, grounds[0]),
      grounds,
      large: size >= 24 || (bold && size >= 18.66),
      image,
    });
  }
  return out;
}

const chan = ([r, g, b]: [number, number, number]) => ({ r: r / 255, g: g / 255, b: b / 255, a: 1 });

/** Labels under WCAG AA (4.5:1, or 3:1 for large text), as readable lines. */
export function lowContrast(where: string, samples: ControlSample[]): string[] {
  return samples
    .filter((s) => !s.image)
    .map((s) => {
      // The worst ground decides; an unreadable ratio is never a pass.
      const ratios = s.grounds.map((g) => ({ g, ratio: hue.contrastRatio(chan(s.fg), chan(g)) as number | null }));
      const worst = ratios.find((r) => r.ratio === null) || ratios.sort((a, b) => (a.ratio as number) - (b.ratio as number))[0];
      return { s, ...worst };
    })
    .filter(({ s, ratio }) => ratio === null || ratio < (s.large ? 3 : 4.5))
    .map(({ s, g, ratio }) => `${where} ${ratio === null ? "unreadable" : `${ratio.toFixed(2)}:1`} rgb(${s.fg}) on rgb(${g}) — ${s.element}`);
}

/** A label over a url() background image was not measured — cannot tell, never a pass. */
export const unmeasuredControls = (where: string, samples: ControlSample[]) =>
  samples.filter((s) => s.image).map((s) => `${where} control over a background image, contrast not measured: ${s.element}`);
