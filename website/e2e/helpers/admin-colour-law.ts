import fs from "node:fs";
import path from "node:path";
import { expect, type Locator } from "@playwright/test";
import hue from "../../app/lib/admin-hue.js";

// The admin's colour law for the journey specs that look at one page region
// (admin-health, admin-overview, admin-secrets-running, admin-primitives).
// It is the same law admin-tokens.spec.ts walks across every route, with the
// same definitions (website/app/lib/admin-hue.js; the palette is DESIGN.md,
// parsed): the admin is dark only, amber appears ONLY on an element that
// carries a finding, a danger or a warning, and there is no green. Public
// pages keep ./design-law (warm and green banned everywhere).

/** DESIGN.md's dark-surface table: the one definition of the admin's palette. */
const DESIGN = hue.parseDesignTokens(fs.readFileSync(path.join(__dirname, "..", "..", "..", "DESIGN.md"), "utf8"));

/** A DESIGN.md dark-surface token (`--found`, `--blue-mark`, ...) as channels 0..1. */
export function designColour(name: string) {
  const value = DESIGN.dark[name];
  if (!value) throw new Error(`DESIGN.md has no dark-surface token ${name}`);
  return hue.parseColor(value)!;
}

/** Two colours are the same token's value (alpha and rounding tolerant). */
export function sameColour(a: string, name: string): boolean {
  const got = hue.parseColor(a);
  const want = designColour(name);
  return got !== null && (["r", "g", "b", "a"] as const).every((k) => Math.abs(got[k] - want[k]) < 1 / 255);
}

type Sample = { rgba: [number, number, number, number]; prop: string; element: string; finding: boolean };

/**
 * No amber outside a finding, and no green, inside `root`: every visible
 * element's text, fill, border, outline and SVG colours are normalised through
 * a canvas and judged by admin-hue.js. Fails naming the elements.
 */
export async function expectAmberOnlyOnFindings(root: Locator, where: string): Promise<void> {
  const samples: Sample[] = await root.evaluate((rootEl, findingSelector) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const out: Sample[] = [];
    const seen = new Set<string>();
    const label = (el: Element) => {
      const cls = typeof el.className === "string" ? el.className.trim() : "";
      return el.tagName.toLowerCase() + (cls ? "." + cls.split(" ").slice(0, 2).join(".") : "");
    };
    for (const el of [rootEl, ...rootEl.querySelectorAll("*")]) {
      if (el.getClientRects().length === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.opacity === "0") continue;
      const finding = el.closest(findingSelector) !== null;
      const props: Array<[string, string]> = [
        ["color", cs.color],
        ["background-color", cs.backgroundColor],
        ["border-color", cs.borderTopColor],
        ["border-left-color", cs.borderLeftColor],
        ["outline-color", cs.outlineStyle === "none" ? "" : cs.outlineColor],
      ];
      if (el instanceof SVGElement) props.push(["fill", cs.fill], ["stroke", cs.stroke]);
      for (const [prop, raw] of props) {
        if (!raw || raw === "none" || raw === "transparent" || raw.startsWith("url(")) continue;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "#010203";
        ctx.fillStyle = raw;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
        if (a === 0) continue;
        const key = `${r},${g},${b},${a},${finding}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ rgba: [r, g, b, a], prop, element: label(el), finding });
      }
    }
    return out;
  }, hue.FINDING_SELECTORS.join(","));

  const offenders = samples.flatMap((s) => {
    const c = { r: s.rgba[0] / 255, g: s.rgba[1] / 255, b: s.rgba[2] / 255, a: s.rgba[3] / 255 };
    const found: string[] = [];
    if (hue.breaksHueLaw(c) === true && !s.finding) found.push(`${s.prop} is amber on ${s.element}, which carries no finding`);
    if (hue.isGreen(c) === true) found.push(`${s.prop} is green on ${s.element}`);
    return found;
  });
  expect(offenders, `${where}: amber outside a finding, or green:\n${offenders.join("\n")}`).toEqual([]);
}
