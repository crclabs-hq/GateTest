'use strict';
/**
 * Where the public support chat launcher is NOT drawn. One definition
 * (Doctrine #4), read by ChatWidget.tsx and pinned by tests/chat-widget-hidden.test.js.
 * /support is the conversation itself; /admin is the owner console, which has
 * its own dark palette and no public chat. Prefix match on whole path
 * segments, so /admin and /admin/secrets hide it and /administrator does not.
 */
const HIDDEN_ON = Object.freeze(['/support', '/admin']);

/** @param {string | null | undefined} pathname */
function chatHiddenOn(pathname) {
  if (!pathname) return false;
  return HIDDEN_ON.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

module.exports = { HIDDEN_ON, chatHiddenOn };
