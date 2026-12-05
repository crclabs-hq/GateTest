'use strict';

/**
 * Where each picture is used on the site (DESIGN.md section 0, rule 3: no picture twice).
 *
 * A picture is a file under /images/ (size suffixes folded: hero-960.webp and hero-1800.webp
 * are one picture) or a scene key from components/visual/scenes.json. A scene key counts
 * wherever a string literal equal to it appears on a line that names a scene (`scene="x"`,
 * `scene: "x"`, `scene={... ?? "x"}`) or inside a const whose name contains SCENE
 * (a lookup map such as SCENE_BY_PRODUCT). A file under a dynamic route segment ([slug])
 * is one template that renders many pages, so its pictures count as reused.
 */

const fs = require('node:fs');
const path = require('node:path');

const IMAGE = /\/images\/([A-Za-z0-9_./-]+?)(?:-(?:960|900|1600|1800|2400))?\.(?:webp|jpg|jpeg|png|avif)/g;
const LITERAL = /["'`]([a-z][a-z-]*)["'`]/g;

/** The 2026-11-16 matte-era render names, retired by DESIGN.md section 0 rule 3. */
const RETIRED_SOURCES = /^(t\d|m\d|q\d|s\d)$/;

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/\.(tsx|ts|jsx|js)$/.test(ent.name)) out.push(p);
  }
  return out;
}

function sceneRegistry(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'website', 'app', 'components', 'visual', 'scenes.json'), 'utf8')).scenes;
}

/** Scene keys a file shows: literals on scene lines, or inside a SCENE* const block. */
function scenesIn(text, keys) {
  const found = new Set();
  let inMap = false;
  for (const line of text.split('\n')) {
    if (/\bconst\s+\w*SCENE\w*\s*[:=]/.test(line)) inMap = true;
    if (inMap || /scene/i.test(line)) {
      for (const m of line.matchAll(LITERAL)) if (keys.has(m[1])) found.add(m[1]);
    }
    if (inMap && /^\s*\}\s*;?\s*$/.test(line)) inMap = false;
  }
  return found;
}

/** Map of picture id -> sorted list of repo-relative files that show it. */
function imageUses(root) {
  const keys = new Set(Object.keys(sceneRegistry(root)));
  const uses = new Map();
  const add = (id, rel) => { if (!uses.has(id)) uses.set(id, new Set()); uses.get(id).add(rel); };
  for (const file of walk(path.join(root, 'website', 'app'))) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (rel.includes('/components/visual/')) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(IMAGE)) add(`image:${m[1]}`, rel);
    for (const k of scenesIn(text, keys)) add(`scene:${k}`, rel);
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

/** Scene keys still rendered from a retired matte-era source. */
function retiredSceneSources(root) {
  return Object.entries(sceneRegistry(root))
    .filter(([, s]) => RETIRED_SOURCES.test(String(s.source).split('/').pop()))
    .map(([k]) => k)
    .sort();
}

module.exports = { imageUses, reusedImages, retiredSceneSources, scenesIn };
