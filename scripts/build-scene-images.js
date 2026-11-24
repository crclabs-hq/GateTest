'use strict';

// Converts the Higgsfield renders named in website/app/components/visual/scenes.json
// into website/public/images/scenes/<key>-<width>.webp (960, 1600 and 2400 wide,
// each under the size budget). sharp is the one Next already ships, so there is
// no new dependency. Usage: node scripts/build-scene-images.js <renders-dir>
// where <renders-dir> holds t1.png ... and sections/*.png.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const REG = JSON.parse(fs.readFileSync(path.join(ROOT, 'website', 'app', 'components', 'visual', 'scenes.json'), 'utf8'));
const OUT = path.join(ROOT, 'website', 'public', 'images', 'scenes');

async function encode(sharp, src, width) {
  for (let q = 80; q >= 40; q -= 6) {
    const buf = await sharp(src).resize({ width, kernel: 'lanczos3' }).webp({ quality: q, effort: 5 }).toBuffer();
    if (buf.length <= REG.budgetBytes) return { buf, q };
  }
  throw new Error(`cannot fit ${src} at ${width}px inside ${REG.budgetBytes} bytes`);
}

async function main() {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: node scripts/build-scene-images.js <renders-dir>');
  const sharp = require(path.join(ROOT, 'website', 'node_modules', 'sharp'));
  fs.mkdirSync(OUT, { recursive: true });
  for (const [key, scene] of Object.entries(REG.scenes)) {
    const src = path.join(dir, `${scene.source}.png`);
    for (const width of REG.widths) {
      const { buf, q } = await encode(sharp, src, width);
      fs.writeFileSync(path.join(OUT, `${key}-${width}.webp`), buf);
      process.stdout.write(`${key}-${width}.webp ${Math.round(buf.length / 1024)}KB q${q}\n`);
    }
  }
}

main().catch((err) => { process.stderr.write(`${err.message}\n`); process.exit(1); });
