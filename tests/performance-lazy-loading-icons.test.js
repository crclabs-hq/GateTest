// perf:lazy-loading — an icon is not a lazy-loading candidate. django admin
// templates/admin/widgets/related_widget_wrapper.html:12-35 renders four
// `<img src="…icon-changelink.svg" alt="" width="24" height="24">` action
// icons beside a form field: lazy loading saves bytes on OFFSCREEN media,
// and a 24px icon sits next to the control it labels. Images whose declared
// width AND height are both ≤ 48px are left out of the ">3 images" count.
// Controls: four content images with no dimensions, four large ones, and a
// page of icons plus four content images keep firing; an icon with only a
// width (height unknown) still counts.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PerformanceModule = require('../src/modules/performance');

function lazy(rel, content) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perf-lazy-'));
  try {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
    const checks = [];
    new PerformanceModule()._checkLazyLoading(root, { addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } });
    return checks.filter((c) => !c.p).map((c) => c.n);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const icon = (name) => `<a class="related-widget-wrapper-link" href="#"><img src="{% static 'admin/img/icon-${name}.svg' %}" alt="" width="24" height="24"></a>`;
const ICONS = ['changelink', 'addlink', 'deletelink', 'viewlink'].map(icon).join('\n');

describe('perf:lazy-loading — icons are not lazy-loading candidates', () => {
  it('NEGATIVE: four 24x24 action icons (django related_widget_wrapper.html)', () => {
    assert.deepStrictEqual(lazy('templates/admin/widgets/related_widget_wrapper.html', `<div>\n${ICONS}\n</div>`), []);
  });

  it('NEGATIVE: JSX icons declared with numeric props', () => {
    const jsx = 'export const Bar = () => (<nav>' + [1, 2, 3, 4].map((i) => `<img src="/i${i}.svg" alt="" width={16} height={16} />`).join('') + '</nav>);';
    assert.deepStrictEqual(lazy('src/Bar.tsx', jsx), []);
  });

  for (const [label, imgs] of [
    ['four content images with no dimensions', [1, 2, 3, 4].map((i) => `<img src="/photo${i}.jpg" alt="p${i}">`)],
    ['four large images', [1, 2, 3, 4].map((i) => `<img src="/photo${i}.jpg" alt="p${i}" width="800" height="600">`)],
    ['icons with only a width (height unknown)', [1, 2, 3, 4].map((i) => `<img src="/i${i}.svg" alt="" width="24">`)],
    ['four icons plus four content images', [...[1, 2, 3, 4].map((i) => `<img src="/i${i}.svg" alt="" width="24" height="24">`), ...[1, 2, 3, 4].map((i) => `<img src="/photo${i}.jpg" alt="p${i}">`)]],
  ]) {
    it(`POSITIVE: ${label} still fires`, () => {
      assert.deepStrictEqual(lazy('public/gallery.html', `<main>\n${imgs.join('\n')}\n</main>`), ['perf:lazy-loading:public/gallery.html']);
    });
  }
});

describe('perf:lazy-loading — review 913ef1e3 (finding 7)', () => {
  it('POSITIVE: data-width / data-height (aspect-ratio data for a lazy-load library) are not the image size', () => {
    const imgs = [1, 2, 3, 4, 5].map((i) => `<img src="photo${i}.jpg" alt="p" data-width="16" data-height="9">`).join('');
    assert.deepStrictEqual(lazy('index.html', `<html><head></head><body>${imgs}</body></html>`), ['perf:lazy-loading:index.html']);
  });

  it('POSITIVE: an inline style that renders the image larger than its 48px attributes is not an icon', () => {
    const imgs = [1, 2, 3, 4, 5].map((i) => `<img src="hero${i}.jpg" alt="p" width="48" height="48" style="width:100%;height:auto">`).join('');
    assert.deepStrictEqual(lazy('index.html', `<html><head></head><body>${imgs}</body></html>`), ['perf:lazy-loading:index.html']);
  });

  it('control: an inline style that keeps the icon at 24px is still an icon', () => {
    const imgs = [1, 2, 3, 4].map((i) => `<img src="/i${i}.svg" alt="" width="24" height="24" style="width: 24px; height: 24px; max-width: 100%; vertical-align: middle">`).join('');
    assert.deepStrictEqual(lazy('index.html', `<nav>${imgs}</nav>`), []);
  });
});
