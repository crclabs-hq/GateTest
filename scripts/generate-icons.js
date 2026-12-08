/**
 * Generate GateTest's browser icon set from the Gloss mark (one definition).
 * Outputs (website/): public/icon.svg, public/logo.svg, public/icon.png, public/icon-400.png,
 * public/icon-180.png (apple-touch), public/icon-192.png, public/icon-512.png,
 * public/icon-maskable-512.png, public/logo-512.png, app/favicon.ico (16/32/48).
 * Run: node scripts/generate-icons.js   (headless Chromium from @playwright/test)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const web = path.join(__dirname, '..', 'website');
const { chromium } = createRequire(path.join(web, 'package.json'))('@playwright/test');

const ARCH = 'M6 20v-9a6 6 0 0 1 12 0v9';
const TILE = 'M9 0h16a9 9 0 0 1 9 9v16a9 9 0 0 1-9 9H9a9 9 0 0 1-9-9V9a9 9 0 0 1 9-9z';
const FLAT = 'M0 0h34v34H0z';
// 160deg CSS gradient on a 34 square: line length 34*(sin160+|cos160|), centre 17,17.
const GRAD = '<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="9.54" y1="-3.49" x2="24.46" y2="37.49">'
  + '<stop offset="0" stop-color="#7DA6FF"/><stop offset=".55" stop-color="#2463EB"/><stop offset="1" stop-color="#163FAE"/></linearGradient>';
// The arch is drawn at 18/34 of the tile (24 * .75 = 18), centred.
const ARCH_G = `<g transform="translate(8 8) scale(.75)" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"><path d="${ARCH}"/></g>`;

// rounded: the design tile with its inner highlight and a ~4% transparent margin;
// false: full-bleed square (apple-touch). The highlight is a hairline INSIDE the
// top edge (inset 0 1px 0 rgba(255,255,255,.7)): the tile outline stroked 2 wide,
// clipped to the tile so only 1 unit shows, fading out down the sides.
function tileSvg(rounded) {
  const shape = rounded ? TILE : FLAT;
  const hi = rounded
    ? `<clipPath id="c"><path d="${shape}"/></clipPath>`
      + '<linearGradient id="h" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="9">'
      + '<stop offset="0" stop-color="#fff" stop-opacity=".7"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>' : '';
  const line = rounded
    ? `<path d="${shape}" fill="none" stroke="url(#h)" stroke-width="2" clip-path="url(#c)"/>` : '';
  const vb = rounded ? '-1.4 -1.4 36.8 36.8' : '0 0 34 34';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="34" height="34"><defs>${GRAD}${hi}</defs>`
    + `<path d="${shape}" fill="url(#g)"/>${line}${ARCH_G}</svg>\n`;
}
// maskable: solid #2463EB, arch inside the 80% safe zone.
function maskableSvg() {
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 34 34" width="34" height="34"><rect width="34" height="34" fill="#2463EB"/>'
    + '<g transform="translate(9.5 9.5) scale(.6)" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round">'
    + `<path d="${ARCH}"/></g></svg>\n`;
}

function ico(pngs) { // PNG-in-ICO container, pngs = [{size, buf}]
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(pngs.length, 4);
  let off = head.length;
  pngs.forEach(({ size, buf }, i) => {
    const o = 6 + 16 * i;
    head[o] = size;
    head[o + 1] = size;
    head.writeUInt16LE(1, o + 4);
    head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(buf.length, o + 8);
    head.writeUInt32LE(off, o + 12);
    off += buf.length;
  });
  return Buffer.concat([head, ...pngs.map((p) => p.buf)]);
}

const ACTION_TIMEOUT_MS = 15000;

async function main() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);
    const png = async (svg, size, transparent) => {
      await page.setViewportSize({ width: size, height: size });
      await page.setContent(
        `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
        { timeout: ACTION_TIMEOUT_MS },
      );
      return page.screenshot({
        omitBackground: transparent,
        clip: { x: 0, y: 0, width: size, height: size },
        timeout: ACTION_TIMEOUT_MS,
      });
    };
    const w = (rel, data) => fs.writeFileSync(path.join(web, rel), data);
    const tile = tileSvg(true);
    w('public/icon.svg', tile);
    w('public/logo.svg', tile);
    for (const [name, size] of [['icon', 400], ['icon-400', 400],['icon-192', 192], ['icon-512', 512], ['logo-512', 512]]) {
      w(`public/${name}.png`, await png(tile, size, true));
    }
    w('public/icon-180.png', await png(tileSvg(false), 180, false));
    w('public/icon-maskable-512.png', await png(maskableSvg(), 512, false));
    const sizes = [16, 32, 48];
    const frames = [];
    for (const size of sizes) frames.push({ size, buf: await png(tile, size, true) });
    w('app/favicon.ico', ico(frames));
  } finally {
    await browser.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
