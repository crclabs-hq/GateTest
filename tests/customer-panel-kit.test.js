// The customer panel (signed-in pages) is built from one kit (components/panel/PanelParts.tsx), and every
// state of every page is drawn: loading, empty, error, not checked, pending, complete, failed (DESIGN.md
// sections 1, 4 and 8). Control pairs: each rule has the real file that must satisfy it and a sample that must not.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.join(__dirname, '..', 'website', 'app');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const PANEL_FILES = [
  'dashboard/page.tsx',
  'dashboard/usage/page.tsx',
  'components/UsageMeter.tsx',
  'account/page.tsx',
  'account/notifications/page.tsx',
  'billing/page.tsx',
  'scan/status/ScanStatusPanels.tsx',
  'scan/status/ScanResultPanels.tsx',
  'scan/status/FixAuthPanel.tsx',
  'components/LiveScanTerminal.tsx',
];

// Utility colours from the retired light palette, and any green or red: the system has blue (passed) and amber (found) only.
const OFF_PALETTE = /\b(?:bg|text|border)-(?:green|emerald|teal|slate|red|rose|sky|amber)-\d{2,3}\b|#059669|#0891b2/;

describe('customer panel: one palette, no retired light-theme colours or green', () => {
  for (const rel of PANEL_FILES) {
    it(`${rel} uses tokens only`, () => {
      assert.doesNotMatch(read(rel), OFF_PALETTE);
    });
  }
  it('control: the matcher does catch the old markup', () => {
    assert.match('className="bg-green-50 border-green-200"', OFF_PALETTE);
    assert.match('style={{ background: "#059669" }}', OFF_PALETTE);
    assert.doesNotMatch('className="glass-card rp-card cp-state"', OFF_PALETTE);
  });
});

describe('customer panel: every page is made from the kit', () => {
  const kit = read('components/panel/PanelParts.tsx');
  it('the kit exports the parts the pages share', () => {
    for (const part of ['PanelShell', 'PanelHead', 'FigurePlate', 'StateCard', 'SkeletonRows', 'PanelMessage']) {
      assert.match(kit, new RegExp(`export function ${part}\\b`), part);
    }
  });
  for (const rel of ['dashboard/page.tsx', 'dashboard/usage/page.tsx', 'account/page.tsx', 'account/notifications/page.tsx', 'billing/page.tsx']) {
    it(`${rel} renders inside PanelShell`, () => {
      assert.match(read(rel), /<PanelShell\b/);
    });
  }
  it('control: a page with its own spinner is not drawn from the kit', () => {
    assert.doesNotMatch(read('dashboard/page.tsx'), /animate-spin/);
    assert.match('<div className="w-8 h-8 border-2 border-accent animate-spin" />', /animate-spin/);
  });
});

describe('customer panel: every state is drawn and says what it is', () => {
  it('the dashboard has loading, error, unverified, empty and ready states', () => {
    const src = read('dashboard/page.tsx');
    for (const state of ['SkeletonRows', 'kind="error"', 'kind="unverified"', 'kind="empty"', 'kind="signedOut"', 'kind="notChecked"']) {
      assert.ok(src.includes(state), state);
    }
  });
  it('a scan row is one of passed, found, failed, running, pending or not read; a finished scan with no readable result is never a pass', () => {
    const src = read('dashboard/page.tsx');
    assert.match(src, /issues === null\) return \{ glyph: "notChecked", word: "Result not read" \}/);
    assert.match(src, /if \(issues > 0\) return \{ glyph: "blocking"/);
    assert.match(src, /return \{ glyph: "pass", word: "Passed" \}/);
    assert.ok(src.indexOf('issues === null') < src.indexOf('glyph: "pass"'), 'the not-read check comes before the pass');
  });
  it('a figure that was not read says "Not read", never a zero or a dash', () => {
    assert.match(read('components/panel/PanelParts.tsx'), /f\.value === null \? \(<><span className="rp-ring" aria-hidden="true" \/>Not read<\/>\)/);
    assert.doesNotMatch(read('dashboard/page.tsx'), /"—"/);
    assert.doesNotMatch(read('components/UsageMeter.tsx'), /"—"/);
  });
  it('the scan page: the pending rows never wear the pass orb, and a failed or finished run shows no pending list', () => {
    const rows = read('scan/status/ScanStatusPanels.tsx');
    assert.match(rows, /if \(mod\.status === "passed"\) return \{ glyph: "notChecked", word: "result pending" \}/);
    assert.match(rows, /if \(pending\) \{/);
    const bar = read('scan/status/ScanResultPanels.tsx');
    assert.match(bar, /if \(loading \|\| isFailed \|\| isComplete \|\| scanResult\?\.status === "expired"\) return null;/);
    // No progress bar, percentage or timer anywhere on the page.
    assert.doesNotMatch(bar, /ProgressBar|rp-progress|rp-fill|displayProgress|setInterval|setTimeout/);
    assert.doesNotMatch(read('scan/status/page.tsx'), /displayProgress|animIndex|setInterval\([^)]*95/);
  });
  it('loading and pending cards are polite status regions; error and failed cards are alerts', () => {
    const kit = read('components/panel/PanelParts.tsx');
    assert.match(kit, /role=\{alert \? "alert" : kind === "loading" \|\| kind === "pending" \? "status" : undefined\}/);
  });
});
