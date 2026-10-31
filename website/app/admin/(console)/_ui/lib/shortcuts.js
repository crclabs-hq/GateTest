'use strict';

/**
 * Keyboard shortcut parsing for the console: two-key sequences ("g f") and the
 * single-key help overlay ("?"). Pure: the caller feeds key presses and a
 * clock, so the timing rule is testable without a browser.
 */

/** The one definition of the sequences: second key after `g` -> pillar. */
const GO_SEQUENCES = Object.freeze({
  o: Object.freeze({ id: 'overview', href: '/admin', label: 'Overview' }),
  f: Object.freeze({ id: 'fleet', href: '/admin/fleet', label: 'Fleet' }),
  m: Object.freeze({ id: 'modules', href: '/admin/modules', label: 'Modules' }),
  t: Object.freeze({ id: 'triad', href: '/admin/triad', label: 'Triad' }),
  n: Object.freeze({ id: 'tenants', href: '/admin/tenants', label: 'Tenants' }),
  s: Object.freeze({ id: 'security', href: '/admin/security', label: 'Security' }),
});

const SEQUENCE_TIMEOUT_MS = 1000;

/**
 * True when a key press belongs to a text field or carries a modifier, so a
 * shortcut must not fire (typing in a search box is not navigation).
 * @param {{ tagName?: string, isContentEditable?: boolean, role?: string | null } | null} target
 * @param {{ metaKey?: boolean, ctrlKey?: boolean, altKey?: boolean }} [mods]
 */
function isTypingContext(target, mods) {
  if (mods && (mods.metaKey || mods.ctrlKey || mods.altKey)) return true;
  if (!target) return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(target.isContentEditable) || target.role === 'textbox';
}

/**
 * @returns {{ feed: (key: string, now: number) => (
 *   { type: 'go', target: { id: string, href: string, label: string } }
 *   | { type: 'help' } | { type: 'pending' } | null) }}
 */
function createSequenceParser() {
  let armedAt = null;
  return {
    feed(key, now) {
      if (armedAt !== null && now - armedAt <= SEQUENCE_TIMEOUT_MS) {
        armedAt = null;
        const target = GO_SEQUENCES[String(key).toLowerCase()];
        // A stray second key is not a restart: "g g f" must not navigate.
        return target ? { type: 'go', target } : null;
      }
      armedAt = null;
      if (key === 'g') {
        armedAt = now;
        return { type: 'pending' };
      }
      if (key === '?') return { type: 'help' };
      return null;
    },
  };
}

module.exports = { GO_SEQUENCES, SEQUENCE_TIMEOUT_MS, isTypingContext, createSequenceParser };
