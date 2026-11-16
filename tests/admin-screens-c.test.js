'use strict';

// Admin screens, glossy finish (DESIGN.md 2026-11-16), group C: Integrations,
// Secrets, Ops app, Launch. Presentation only: these checks pin what the
// restyle must keep (honest states, focus trap, Escape, no value in the
// markup) and what it must not do (a hue, a colour literal, a second
// definition of the destructive style). Each rule has a control that proves
// the check can fail.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ADMIN = path.join(__dirname, '..', 'website', 'app', 'admin');
const read = (...p) => fs.readFileSync(path.join(ADMIN, ...p), 'utf8');

const SHARED_CSS = read('integrations', 'screens.css');
const SECRETS_CSS = read('secrets', 'secrets.css');
const HN_CSS = read('hn-launch', 'hn-launch.css');
const MY_CSS = { 'integrations/screens.css': SHARED_CSS, 'secrets/secrets.css': SECRETS_CSS, 'hn-launch/hn-launch.css': HN_CSS };
const rule = (css, selector) => {
  const esc = selector.replace(/[.[\]()*+?^$|\\]/g, '\\$&');
  const m = css.match(new RegExp(`(?:^|\\n)${esc} \\{([^}]*)\\}`));
  return m ? m[1] : null;
};

describe('the four screens carry no colour literal and no warm utility', () => {
  const LITERAL = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
  for (const [name, css] of Object.entries(MY_CSS)) {
    it(`${name}: tokens only`, () => {
      assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), LITERAL);
    });
  }
  it('CONTROL: the literal check catches a planted hex and rgba()', () => {
    assert.match('a { color: #f08a3c; }', LITERAL);
    assert.match('a { background: rgba(1, 2, 3, .5); }', LITERAL);
  });
  const WARM = /\b(?:bg|text|border|ring)-(?:red|rose|amber|orange|yellow|green|emerald|indigo)-\d/;
  for (const f of ['integrations/tallrig/page.tsx', 'devices/DevicesPanel.tsx', 'hn-launch/page.tsx', 'hn-launch/DraftCard.tsx']) {
    it(`${f}: no warm Tailwind utility`, () => assert.doesNotMatch(read(...f.split('/')), WARM));
  }
});

describe('Integrations: the three answers are drawn, not one rose box', () => {
  const src = read('integrations', 'tallrig', 'page.tsx');
  it('"Not checked" from the server is cannot-tell (dashed, ring); any other failure is failed', () => {
    assert.match(src, /const cannotTell = error !== null && error\.startsWith\("Not checked"\)/);
    assert.match(src, /data-state=\{cannotTell \? "cannot-tell" : "failed"\}/);
    assert.match(src, /<Mark kind=\{cannotTell \? "notrun" : "failed"\} \/>/);
    assert.match(src, /No event list is shown because none was read/);
  });
  it('an empty ledger is a read that worked, said so; a list is only drawn after a read', () => {
    assert.match(src, /The ledger was read and holds none/);
    assert.match(src, /\{data\?\.events && \(/);
  });
  it('only a failed job is drawn as a finding, by data-finding (the amber law reads that selector)', () => {
    assert.match(src, /data-finding=\{e\.type === "job\.failed" \? "" : undefined\}/);
    assert.match(rule(SHARED_CSS, '.gt-pill[data-finding]') || '', /found-ink/);
  });
  it('the shell already owns the <main>: this page does not nest another', () => {
    assert.doesNotMatch(src, /<main/);
    assert.doesNotMatch(read('hn-launch', 'page.tsx'), /<main/);
  });
  it('the table is a named, keyboard-reachable region with scoped headers', () => {
    assert.match(src, /role="region" aria-label="Tallrig push events" tabIndex=\{0\}/);
    assert.equal((src.match(/<th scope="col">/g) || []).length, 6);
  });
});

describe('Ops app: pair and revoke keep their guard and say what happened', () => {
  const src = read('devices', 'DevicesPanel.tsx');
  it('Revoke is the destructive style, still named for its phone', () => {
    assert.match(src, /className="gt-admin-btn gt-destructive"[\s\S]{0,120}aria-label=\{`Revoke \$\{d\.name\}`\}/);
  });
  it('a failed revoke is an alert with the failed mark, not a green-looking status', () => {
    assert.match(src, /role=\{note\.ok \? "status" : "alert"\}/);
    assert.match(src, /<Mark kind=\{note\.ok \? "pass" : "failed"\} \/>/);
  });
  it('the pairing code stays a status that says it is shown once', () => {
    assert.match(src, /role="status"/);
    assert.match(src, /Shown once; mint another if you lose it/);
  });
});

describe('Launch: empty is only claimed after a poll of THIS thread that worked', () => {
  const src = read('hn-launch', 'page.tsx');
  const hook = read('hn-launch', 'useHnLaunch.ts');
  // The real functions the page and hook use, not a copy of their condition.
  const { loadTsTree } = require('./helpers/load-ts-tree');
  const model = loadTsTree('app/admin/hn-launch/hn-model.ts');
  const watched = { visibleCount: 0, storyId: '43210000', lastPolledAt: '2026-11-17T01:00:00Z', error: null, polling: false };

  it('the page asks mayClaimNoNewComments, and an unread thread says "Not read"', () => {
    assert.match(src, /const claimsEmpty = mayClaimNoNewComments\(\{[^}]*lastPolledAt, error, polling \}\)/);
    assert.match(src, /\{claimsEmpty && \(/);
    assert.match(src, /Not read: this thread has not been polled yet/);
  });

  it('a story change after a successful poll returns to not read', () => {
    assert.equal(model.mayClaimNoNewComments(watched), true, 'anti-vacuity: a successful poll of the watched story may claim empty');
    // Change story: the hook applies UNREAD to lastPolledAt / error before anything is read.
    const afterChange = { ...watched, storyId: '99999999', lastPolledAt: model.UNREAD.lastPolledAt, error: model.UNREAD.error };
    assert.equal(model.UNREAD.lastPolledAt, null);
    assert.equal(model.UNREAD.storyMeta, null);
    assert.equal(model.UNREAD.stats, null);
    assert.deepEqual(model.UNREAD.drafts, []);
    assert.equal(model.readOk(afterChange.lastPolledAt, afterChange.error), false);
    assert.equal(model.mayClaimNoNewComments(afterChange), false, 'the new thread has not been read: no claim');
  });

  it('CONTROL: a successful poll of the NEW story then reads as read, and a failed one never does', () => {
    const polledNew = { visibleCount: 0, storyId: '99999999', lastPolledAt: '2026-11-17T01:05:00Z', error: null, polling: false };
    assert.equal(model.readOk(polledNew.lastPolledAt, polledNew.error), true);
    assert.equal(model.mayClaimNoNewComments(polledNew), true);
    assert.equal(model.mayClaimNoNewComments({ ...polledNew, error: 'HN did not answer' }), false, 'a failure after a read clears the claim');
    assert.equal(model.mayClaimNoNewComments({ ...polledNew, polling: true }), false, 'not while a poll is in flight');
    assert.equal(model.mayClaimNoNewComments({ ...polledNew, visibleCount: 1 }), false, 'not with a draft showing');
    assert.equal(model.mayClaimNoNewComments({ ...polledNew, storyId: '' }), false, 'not with nothing watched');
  });

  it('the hook resets all five fields on a story change, before the auto-poll loop, and drops a stale in-flight answer', () => {
    const reset = hook.indexOf('storyRef.current = storyId;');
    const loop = hook.indexOf('// Auto-poll loop');
    assert.ok(reset > 0 && loop > reset, 'the reset effect is declared before the loop');
    const block = hook.slice(reset, hook.indexOf('}, [storyId, setError]);', reset));
    for (const f of ['setDrafts(UNREAD.drafts)', 'setLastPolledAt(UNREAD.lastPolledAt)', 'setStoryMeta(UNREAD.storyMeta)', 'setStats(UNREAD.stats)', 'setError(UNREAD.error)']) {
      assert.ok(block.includes(f), f);
    }
    assert.match(hook, /if \(storyRef\.current !== storyId\) return;/);
  });

  it('CONTROL: without the reset a story change would keep the old reading (the claim stays true)', () => {
    const stale = { ...watched, storyId: '99999999' }; // lastPolledAt of the OLD story left in place
    assert.equal(model.mayClaimNoNewComments(stale), true, 'this is the defect the reset removes');
  });

  it('nothing posts to HN: the card only copies and links out', () => {
    const card = read('hn-launch', 'DraftCard.tsx');
    assert.match(card, /target="_blank" rel="noreferrer"/);
    assert.doesNotMatch(card + src + read('hn-launch', 'hn-api.ts'), /method:\s*"POST"[\s\S]{0,200}news\.ycombinator/);
  });
});

describe('Secrets: dialogs and drawers are glass sheets that trap focus and close on Escape', () => {
  const modal = read('secrets', 'Modal.tsx');
  it('Modal keeps its showModal, Tab wrap, Escape and focus-return behaviour', () => {
    assert.match(modal, /dialog\.showModal\(\)/);
    assert.match(modal, /e\.key === "Escape"/);
    assert.match(modal, /e\.key !== "Tab"/);
    assert.match(modal, /previous\?\.focus\(\)/);
    assert.match(modal, /aria-modal="true"/);
  });
  it('the sheet is the glass recipe over a navy base, centred, with a lit edge while focus is inside', () => {
    const sheet = rule(SECRETS_CSS, '.gs-dialog') || '';
    assert.match(sheet, /var\(--gt-admin-glass-fill\)/);
    assert.match(sheet, /backdrop-filter:\s*var\(--gt-admin-blur\)/);
    assert.match(sheet, /border-radius:\s*var\(--gt-admin-radius-panel\)/);
    assert.match(sheet, /inset:\s*0;[\s\S]*margin:\s*auto/);
    assert.match(rule(SECRETS_CSS, '.gs-dialog:focus-within') || '', /var\(--gt-admin-lit-line\)/);
    assert.match(SECRETS_CSS, /\.gs-dialog :is\(button, input, a, summary, \[tabindex\]\):focus-visible \{ outline: 2px solid var\(--gt-admin-sky\)/);
  });
  it('the drawer is the same sheet pinned right', () => {
    assert.match(rule(SECRETS_CSS, '.gs-drawer') || '', /inset:\s*0 0 0 auto/);
  });
  it('every dialog is a Modal (so every one traps focus)', () => {
    for (const f of ['SetSecretDialog', 'RevealDialog', 'DeleteDialog', 'DropKeysDialog', 'StepUpDialog', 'AuditDrawer', 'HistoryDrawer']) {
      assert.match(read('secrets', `${f}.tsx`), /<Modal /, f);
    }
  });
  it('the step-up sentence reads whole (it once carried a stray "A")', () => {
    const src = read('secrets', 'StepUpDialog.tsx');
    assert.match(src, /an authenticator or recovery code\.\s*\n\s*It stays fresh for 15 minutes\./);
    assert.doesNotMatch(src, /recovery code\. A\s*\n/);
  });
  it('a failed action is the amber square by data-state, not by tone alone', () => {
    assert.match(read('secrets', 'PanelHeader.tsx'), /data-state=\{n\.tone === "attention" \? "failed" : undefined\}/);
    assert.match(SECRETS_CSS, /\.gs-notice\[data-state="failed"\]::before/);
  });
  it('the passed mark is the orb; the panel markup never carries a value', () => {
    assert.match(rule(SECRETS_CSS, '.gs-mark.dot.accent') || '', /var\(--gt-admin-orb\)/);
    const table = read('secrets', 'SecretsTable.tsx');
    assert.doesNotMatch(table, /\.value\b/);
  });
});

describe('destructive actions: shape and word, one definition, no hue', () => {
  const base = rule(SHARED_CSS, '.gt-destructive:is(.gs-btn, .gt-admin-btn)') || '';
  it('a rounded rectangle (not the pill), a 2 px ink outline, no amber', () => {
    assert.match(base, /border-radius:\s*var\(--gt-admin-radius-inner\)/);
    assert.match(base, /border:\s*2px solid var\(--gt-admin-ink-1\)/);
    assert.doesNotMatch(base, /found|warn/);
  });
  it('the solid confirm is a pale lacquer with navy text, never red or amber', () => {
    const solid = rule(SHARED_CSS, '.gt-destructive.gt-solid:is(.gs-btn, .gt-admin-btn)') || '';
    assert.match(solid, /color:\s*var\(--gt-admin-navy-2\)/);
    assert.doesNotMatch(solid, /found|warn/);
  });
  it('Delete, Revoke and Remove-and-apply use it, each with its verb on the button', () => {
    assert.match(read('secrets', 'SecretsTable.tsx'), /gt-destructive[\s\S]{0,260}Delete/);
    assert.match(read('secrets', 'DeleteDialog.tsx'), /gt-destructive gt-solid[\s\S]{0,120}Delet/);
    assert.match(read('secrets', 'DropKeysDialog.tsx'), /gt-destructive gt-solid[\s\S]{0,200}Remove/);
    assert.match(read('devices', 'DevicesPanel.tsx'), /gt-destructive[\s\S]{0,200}Revoke/);
  });
  it('the old second definition is gone from secrets.css', () => {
    assert.doesNotMatch(SECRETS_CSS, /\.gs-btn\.destructive/);
  });
});

describe('the sheen is lowered where small text sits in the corner (DESIGN.md section 7)', () => {
  it('the plates of these screens use the low-sheen glass, built from tokens', () => {
    const root = rule(SHARED_CSS, '.gt-scr') || '';
    assert.match(root, /--gt-scr-glass:[\s\S]*color-mix\(in srgb, var\(--gt-admin-white\) 6%, transparent\)[\s\S]*var\(--gt-admin-glass-fill\)/);
    assert.match(SHARED_CSS, /\.gt-scr :is\(\.gt-panel, \.gt-stat-strip, \.gt-code-plate, \.gt-plate\) \{\s*background: var\(--gt-scr-glass\);/);
  });
  it('no ink-3 on any plate of these screens (it fails on glass)', () => {
    for (const [name, css] of Object.entries(MY_CSS)) assert.doesNotMatch(css, /--gt-admin-ink-3/, name);
  });
});
