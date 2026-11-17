'use strict';

// The public support chat launcher must not render inside the admin: it is a
// teal button outside the admin scope, and the admin walk bans green.
// Control pair: hidden where it must be, shown where it must stay.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chatHiddenOn } = require('../website/app/components/chat-hidden.js');

describe('chat launcher visibility', () => {
  it('is hidden on /admin and every /admin route, and on /support', () => {
    for (const p of ['/admin', '/admin/secrets', '/admin/integrations/tallrig', '/support', '/support/x']) {
      assert.equal(chatHiddenOn(p), true, p);
    }
  });

  it('control: still shown on public pages, and a look-alike prefix is not hidden', () => {
    for (const p of ['/', '/pricing', '/administrator', '/supporters', null, undefined, '']) {
      assert.equal(chatHiddenOn(p), false, String(p));
    }
  });

  it('the widget uses this one definition, not a second list', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'components', 'ChatWidget.tsx'), 'utf8');
    assert.match(src, /chatHiddenOn\(pathname\)/);
    assert.doesNotMatch(src, /HIDDEN_ON/);
  });
});
