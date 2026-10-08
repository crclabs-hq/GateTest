import hue from "../app/lib/admin-hue.js";

// Contrast half of the admin walk (website/e2e/admin-tokens.spec.ts).
//
// Reviewer, PR #991: the hue walk judged hue, not contrast, so a primary
// button whose inline background beat the ink rule rendered #000 on #111827
// (1.18:1) in Black and the walk stayed green. Every enabled control with a
// label is measured here: its label colour against the background actually
// behind it (every ancestor layer composited down to the canvas), judged with
// the WCAG ratio from website/app/lib/admin-hue.js — the one definition.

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

  const COLOR_TOKEN = /(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)|#[0-9a-f]{3,8}\b/gi;
  const out: ControlSample[] = [];
  for (const el of document.querySelectorAll(selector)) {
    if (el.getClientRects().length === 0) continue;
    if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") continue;
    // The label's own colour: the element holding the first visible text.
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let label: Element | null = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if ((n.textContent || "").trim() && n.parentElement && n.parentElement.getClientRects().length) {
        label = n.parentElement;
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
      const stops = bi === "none" ? [] : (bi.match(COLOR_TOKEN) || []).map(rgba).filter((c): c is [number, number, number, number] => !!c);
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
