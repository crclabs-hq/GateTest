'use strict';

/**
 * Where each picture is used on the site (DESIGN.md section 0, rule 3: no image twice).
 * A picture is a scene key (`scene="x"`) or a file under /images/, size suffixes folded
 * (hero-960.webp and hero-1800.webp are one picture). A file under a dynamic route
 * segment ([slug]) is one template that renders many pages, so its pictures count as reused.
 */

const fs = require('node:fs');
const path = require('node:path');

const REF = /scene="([a-z]+)"|\/images\/([A-Za-z0-9_./-]+?)(?:-(?:960|900|1600|1800|2400))?\.(?:webp|jpg|jpeg|png|avif)/g;

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/\.(tsx|ts|jsx|js)$/.test(ent.name)) out.push(p);
  }
  return out;
}

/** Map of picture id -> sorted list of repo-relative files that show it. */
function imageUses(root) {
  const app = path.join(root, 'website', 'app');
  const uses = new Map();
  for (const file of walk(app)) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (rel.includes('/components/visual/')) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(REF)) {
      const id = m[1] ? `scene:${m[1]}` : `image:${m[2]}`;
      if (!uses.has(id)) uses.set(id, new Set());
      uses.get(id).add(rel);
    }
  }
  return new Map([...uses].map(([k, v]) => [k, [...v].sort()]));
}

/** Pictures used by more than one file, or by any template under a dynamic segment. */
function reusedImages(uses) {
  const out = {};
  for (const [id, files] of uses) {
    if (files.length > 1 || files.some((f) => /\/\[[^\]]+\]\//.test(f))) out[id] = files;
  }
  return out;
}

module.exports = { imageUses, reusedImages };
