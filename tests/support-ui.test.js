// =============================================================================
// SUPPORT AGENT UI — source-level pins for the three web surfaces
// =============================================================================
// The behaviour is proved in a browser by website/e2e/support-agent.spec.ts
// (the widget, /support and the dashboard panel, against stubbed answers in
// agent mode and the real stateless route with the agent off). This file keeps the wiring in the fast suite, where every push
// runs it: one conversation component behind all three surfaces, the widget
// mounted on every page, /support served (not redirected away), the request
// body never carrying history.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.join(__dirname, '..', 'website');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

describe('support UI wiring', () => {
  it('the widget is mounted on every page by the root layout', () => {
    assert.match(read('app/layout.tsx'), /<ChatWidget \/>/);
  });

  it('widget, /support and the dashboard all render the one SupportConversation', () => {
    assert.match(read('app/components/ChatWidget.tsx'), /<SupportConversation variant="widget"/);
    assert.match(read('app/support/page.tsx'), /<SupportConversation variant="page"/);
    assert.match(read('app/dashboard/page.tsx'), /<SupportConversation variant="panel"/);
  });

  it('/support is a page, not a redirect, and the sitemap lists it', () => {
    const cfg = read('next.config.ts');
    assert.doesNotMatch(cfg, /source: "\/support"/);
    assert.match(cfg, /\{ source: "\/contact", destination: "\/support", permanent: false \}/);
    assert.ok(require(path.join(__dirname, '..', 'website', 'app', 'lib', 'seo', 'static-routes.js')).sitemapStaticRoutes(path.join(__dirname, '..', 'website', 'app')).includes('/support'));
  });

  it('the browser sends only the message, the conversation id and an optional reply address', () => {
    const hook = read('app/components/support/useSupportChat.ts');
    assert.match(hook, /body: JSON\.stringify\(\{ message, conversationId, \.\.\.\(opts\.contactEmail \? \{ contactEmail: opts\.contactEmail \} : \{\}\) \}\)/);
    assert.doesNotMatch(hook, /messages:/);
  });

  it('every reply state the engine can return has a label, and labels are text', () => {
    // The labels are one definition in lib/support/client.js (unit-tested in
    // tests/support-ui-review.test.js); the component renders it.
    const labels = read('app/lib/support/client.js');
    for (const state of ['answered', 'facts_only', 'handoff', 'refused']) assert.match(labels, new RegExp(`case '${state}':`));
    for (const m of ['off', 'capped', 'unavailable']) assert.match(labels, new RegExp(`modelState === '${m}'`));
    const src = read('app/components/support/SupportConversation.tsx');
    assert.match(src, /data-testid="support-state">\{label\}/);
    assert.match(src, /role="log"/);
    assert.match(src, /aria-live="polite"/);
  });
});
