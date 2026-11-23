'use strict';
/**
 * Every og:image the app emits must resolve to a real file or route. The default
 * share image pointed at /og.png, which never existed, so every social card on
 * six pages was a 404. The Next way is a file-based metadata route
 * (website/app/opengraph-image.tsx, served at /opengraph-image).
 *
 * Control: the resolver must reject a path that does not exist (the old /og.png),
 * so a green result here is not "found nothing to check".
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const APP = path.join(WEB, 'app');

/** A site-relative URL path resolves when a public file or an app route/metadata file serves it. */
function resolves(urlPath) {
  const rel = urlPath.replace(/^\/+/, '').split(/[?#]/)[0];
  if (!rel) return false;
  if (fs.existsSync(path.join(WEB, 'public', rel))) return true;
  const base = path.join(APP, rel);
  const noExt = base.replace(/\.[a-z0-9]+$/i, '');
  const candidates = [];
  for (const ext of ['tsx', 'ts', 'js', 'jsx']) {
    candidates.push(`${base}.${ext}`, path.join(base, `route.${ext}`), `${noExt}.${ext}`, path.join(noExt, `route.${ext}`));
  }
  return candidates.some((c) => fs.existsSync(c));
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.next'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(tsx?|jsx?)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Site-relative image paths named by `ogImage:` or an `images:` metadata field. */
function declaredImagePaths() {
  const found = [];
  const re = /(?:ogImage|images)\s*:\s*\[?\s*(?:\{\s*url:\s*)?`?\$?\{?(?:SITE_URL|SITE\.baseUrl)?\}?(\/[A-Za-z0-9_./-]+)/g;
  for (const f of walk(APP)) {
    const src = fs.readFileSync(f, 'utf8');
    let m;
    while ((m = re.exec(src))) found.push({ file: path.relative(ROOT, f), url: m[1] });
  }
  return found;
}

describe('og:image resolves', () => {
  it('control: a path with no file or route does not resolve (the old /og.png)', () => {
    assert.equal(resolves('/og.png'), false);
    assert.equal(resolves('/no-such-image.png'), false);
  });

  it('control: the metadata route and a public asset do resolve', () => {
    assert.equal(resolves('/opengraph-image'), true);
    assert.equal(resolves('/icon-512.png'), true);
  });

  it('the default share image (SITE.ogImage) resolves', () => {
    const src = fs.readFileSync(path.join(APP, 'lib', 'seo', 'schema.ts'), 'utf8');
    const m = src.match(/ogImage:\s*`\$\{SITE_URL\}(\/[^`]+)`/);
    assert.ok(m, 'control: SITE.ogImage is declared as ${SITE_URL}/path');
    assert.equal(resolves(m[1]), true, `${m[1]} has no file or route`);
  });

  it('every image path a page declares resolves', () => {
    const declared = declaredImagePaths();
    assert.ok(declared.length >= 1, 'control: at least the default image is found');
    const bad = declared.filter((d) => !resolves(d.url)).map((d) => `${d.file}: ${d.url}`);
    assert.deepEqual(bad, []);
  });
});
