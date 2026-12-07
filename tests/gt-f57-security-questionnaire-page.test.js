'use strict';

/**
 * GT-F.57: Node-native (`node:test`) SSR and React tree tests for:
 * - website/app/security/QuestionnaireTable.tsx (filter buttons, table markup, escaping)
 * - website/app/security/page.tsx (metadata, landmarks, JSON-LD, links, disclosure, a11y)
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { WEB } = require('./helpers/load-ts-route');

const React = require(path.join(WEB, 'node_modules', 'react'));
const { renderToStaticMarkup } = require(path.join(WEB, 'node_modules', 'react-dom', 'server'));
const { summarizeQuestionnaire } = require(path.join(WEB, 'app', 'lib', 'security-questionnaire.js'));
const questionnaire = require(path.join(WEB, 'app', 'data', 'security-questionnaire.json'));

function MockLink({ href, children, ...rest }) {
  return React.createElement('a', { href, ...rest }, children);
}
function MockNonceScript(props) {
  return React.createElement('script', props);
}

const { QuestionnaireTable } = loadTsTree('app/security/QuestionnaireTable.tsx');
const schemaMod = loadTsTree('app/lib/seo/schema.ts');
const disclosureMod = loadTsTree('app/security/disclosure-policy.ts');
const pageMod = loadTsTree('app/security/page.tsx', {
  'next/link': { __esModule: true, default: MockLink },
  '@/app/lib/seo/NonceScript': { NonceScript: MockNonceScript },
  './QuestionnaireTable': { QuestionnaireTable },
});

const SecurityPage = pageMod.default;
const { metadata } = pageMod;

function isElementNode(node) {
  return typeof node === 'object' && node !== null && 'type' in node && 'props' in node;
}

function findElements(node, predicate, ancestors = []) {
  if (node == null || typeof node === 'boolean') return [];
  if (Array.isArray(node)) return node.flatMap((c) => findElements(c, predicate, ancestors));
  if (!isElementNode(node)) return [];
  const matches = predicate(node, ancestors) ? [node] : [];
  if (node.props && 'children' in node.props) {
    matches.push(...findElements(node.props.children, predicate, [...ancestors, node]));
  }
  return matches;
}

function collectText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (isElementNode(node) && node.props && 'children' in node.props) return collectText(node.props.children);
  return '';
}

function renderTable(data) {
  return renderToStaticMarkup(React.createElement(QuestionnaireTable, { data }));
}

function extractButtons(html) {
  return [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => ({
    attrs: m[1] || '',
    text: (m[2] || '').trim(),
  }));
}

function buildSampleTableData() {
  return {
    schemaVersion: 1,
    lastVerified: '2026-04-01',
    policy: 'Every claim links directly to verified source files.',
    categories: [
      { id: 'access-control', title: 'Access Control', description: 'Authentication, tenant isolation, and role checks.' },
      { id: 'compliance', title: 'Compliance', description: 'Third-party certifications and audit readiness.' },
      { id: 'empty-section', title: 'Unused Section', description: 'Should not be rendered when no rows reference this category.' },
    ],
    rows: [
      {
        id: 'AC-01', category: 'access-control', status: 'available',
        question: 'Is role-based access control enforced on API routes?',
        answer: 'Every API handler validates tenant and role permissions before execution.',
        codeEvidence: ['src/auth/rbac.ts', 'src/api/middleware.ts'],
      },
      {
        id: 'AC-02', category: 'access-control', status: 'partial',
        question: 'Does the platform support SAML SSO?',
        answer: 'OIDC SSO is live; SAML assertion consumer flow is behind a feature flag.',
        codeEvidence: ['src/auth/oidc.ts'],
      },
      {
        id: 'CP-01', category: 'compliance', status: 'not_available',
        question: 'Do you hold an active SOC 2 Type II report?',
        answer: 'SOC 2 Type II audit has not been completed yet.',
        codeEvidence: [],
      },
    ],
  };
}

describe('QuestionnaireTable SSR rendering', () => {
  it('renders filter buttons with accurate status counts and initial active state', () => {
    const html = renderTable(buildSampleTableData());
    assert.ok(html.includes('role="group"'));
    assert.ok(html.includes('aria-label="Filter questionnaire by status"'));

    const buttons = extractButtons(html);
    assert.equal(buttons.length, 5);
    assert.equal(buttons[0].text, 'All rows (3)');
    assert.ok(buttons[0].attrs.includes('type="button"'));
    assert.ok(buttons[0].attrs.includes('aria-pressed="true"'));
    assert.ok(buttons[0].attrs.includes('class="btn-primary pp-btn"'));

    for (const [idx, label] of [[1, 'Available (1)'], [2, 'Partial (1)'], [3, 'Not available (1)']]) {
      assert.equal(buttons[idx].text, label);
      assert.ok(buttons[idx].attrs.includes('aria-pressed="false"'));
      assert.ok(buttons[idx].attrs.includes('class="btn-secondary pp-btn"'));
    }
    assert.equal(buttons[4].text, 'Download JSON');
    assert.ok(buttons[4].attrs.includes('type="button"'));
    assert.ok(buttons[4].attrs.includes('class="btn-secondary pp-btn"'));
  });

  it('renders non-empty categories, accessible headers/badges, and code evidence with fallback', () => {
    const html = renderTable(buildSampleTableData());

    assert.ok(html.includes('id="q-access-control"'));
    assert.ok(html.includes('<h3>Access Control</h3>'));
    assert.ok(html.includes('Authentication, tenant isolation, and role checks.'));
    assert.ok(html.includes('<caption>Access Control: 2 rows shown</caption>'));
    assert.ok(html.includes('id="q-compliance"'));
    assert.ok(html.includes('<h3>Compliance</h3>'));
    assert.ok(html.includes('Third-party certifications and audit readiness.'));
    assert.ok(html.includes('<caption>Compliance: 1 row shown</caption>'));
    assert.ok(!html.includes('id="q-empty-section"'));
    assert.ok(!html.includes('Unused Section'));

    for (const col of ['Control', 'Status', 'Answer', 'Code evidence']) {
      assert.ok(html.includes(`<th scope="col">${col}</th>`));
    }
    assert.ok(html.includes('<th scope="row"'));
    assert.ok(html.includes('Is role-based access control enforced on API routes?'));
    for (const id of ['AC-01', 'AC-02', 'CP-01']) assert.ok(html.includes(`>${id}</div>`));

    assert.ok(html.includes('<span class="pp-status"><span class="pp-orb" aria-hidden="true"></span>Available</span>'));
    assert.ok(html.includes('<span class="pp-status"><span class="pp-dia" aria-hidden="true"></span>Partial</span>'));
    assert.ok(html.includes('<span class="pp-status"><span class="pp-ring" aria-hidden="true"></span>Not available</span>'));

    assert.ok(html.includes('<code class="pp-code">src/auth/rbac.ts</code>'));
    assert.ok(html.includes('<code class="pp-code">src/api/middleware.ts</code>'));
    assert.ok(html.includes('<code class="pp-code">src/auth/oidc.ts</code>'));
    assert.ok(html.includes('<span>Not available</span>'));

    const tbodies = [...html.matchAll(/<tbody>([\s\S]*?)<\/tbody>/g)];
    assert.equal(tbodies.length, 2);
    assert.ok(tbodies[1][1].includes('<span>Not available</span>'));
    assert.ok(!tbodies[1][1].includes('<code class="pp-code">'));
  });

  it('handles empty rows, orphan categories, and HTML-escapes special characters', () => {
    const emptyHtml = renderTable({
      schemaVersion: 1, lastVerified: '2026-04-01', policy: 'Empty state check.',
      categories: [{ id: 'net', title: 'Network', description: 'Network controls.' }],
      rows: [],
    });
    assert.deepEqual(
      extractButtons(emptyHtml).map((b) => b.text),
      ['All rows (0)', 'Available (0)', 'Partial (0)', 'Not available (0)', 'Download JSON'],
    );
    assert.ok(!emptyHtml.includes('<table'));
    assert.ok(!emptyHtml.includes('id="q-net"'));

    const orphanHtml = renderTable({
      schemaVersion: 1, lastVerified: '2026-04-01', policy: 'Orphan category check.',
      categories: [{ id: 'crypto', title: 'Encryption', description: 'Data protection.' }],
      rows: [
        { id: 'CR-01', category: 'crypto', question: 'Is TLS enforced?', status: 'available', answer: 'TLS 1.3.', codeEvidence: ['infra/tls.conf'] },
        { id: 'ORPHAN-01', category: 'unlisted', question: 'Unmapped control', status: 'available', answer: 'Orphan.', codeEvidence: [] },
      ],
    });
    assert.deepEqual(
      extractButtons(orphanHtml).slice(0, 4).map((b) => b.text),
      ['All rows (2)', 'Available (2)', 'Partial (0)', 'Not available (0)'],
    );
    assert.ok(orphanHtml.includes('<caption>Encryption: 1 row shown</caption>'));
    assert.ok(!orphanHtml.includes('ORPHAN-01'));

    const xssHtml = renderTable({
      schemaVersion: 1, lastVerified: '2026-04-01', policy: 'XSS escaping check.',
      categories: [{ id: 'appsec', title: 'AppSec & Escaping', description: 'Handles <unsafe> input.' }],
      rows: [{
        id: 'AS-01', category: 'appsec', question: 'Are <script> tags escaped?', status: 'available',
        answer: 'Outputs "escaped" & safe HTML.', codeEvidence: ['src/render/<safe>&clean.ts'],
      }],
    });
    assert.ok(!xssHtml.includes('<script>'));
    assert.ok(xssHtml.includes('AppSec &amp; Escaping'));
    assert.ok(xssHtml.includes('Handles &lt;unsafe&gt; input.'));
    assert.ok(xssHtml.includes('Are &lt;script&gt; tags escaped?'));
    assert.ok(xssHtml.includes('Outputs &quot;escaped&quot; &amp; safe HTML.'));
    assert.ok(xssHtml.includes('<code class="pp-code">src/render/&lt;safe&gt;&amp;clean.ts</code>'));
  });
});

describe('SecurityPage (/security) metadata, tree, JSON-LD, links, and a11y', () => {
  const expectedSummary = summarizeQuestionnaire(questionnaire);
  const expectedMailto = `mailto:${disclosureMod.SECURITY_CONTACT}?subject=${encodeURIComponent('Security report')}`;

  it('exports page metadata with title, description, and /security path', () => {
    assert.ok(metadata);
    const titleText = typeof metadata.title === 'string' ? metadata.title : JSON.stringify(metadata.title);
    assert.ok(titleText.includes('Security questionnaire and vulnerability disclosure | GateTest'));
    assert.ok(metadata.description.includes('Code-verified answers to the enterprise security questionnaire'));
    assert.ok(metadata.description.includes('safe harbour'));
    assert.ok(JSON.stringify(metadata).includes('/security'));
  });

  it('renders root main landmark, exact status counts, QuestionnaireTable, and full static markup', () => {
    const tree = SecurityPage();
    assert.equal(isElementNode(tree), true);
    assert.equal(tree.type, 'main');
    assert.equal(tree.props.className, 'pp');
    assert.equal(expectedSummary.total, expectedSummary.available + expectedSummary.partial + expectedSummary.not_available);
    assert.ok(expectedSummary.total > 0);

    const fullText = collectText(tree);
    assert.ok(fullText.includes(`${expectedSummary.total} rows verified against code on ${questionnaire.lastVerified}:`));
    assert.ok(fullText.includes(`${expectedSummary.available} available.`));
    assert.ok(fullText.includes(`${expectedSummary.partial} partial.`));
    assert.ok(fullText.includes(`${expectedSummary.not_available} not available.`));

    const qSection = findElements(tree, (el) => el.type === 'section' && el.props?.id === 'questionnaire')[0];
    assert.ok(qSection);
    const qText = collectText(qSection);
    assert.ok(qText.includes(questionnaire.policy));
    assert.ok(qText.includes(`Available (${expectedSummary.available})`));
    assert.ok(qText.includes(`Partial (${expectedSummary.partial})`));
    assert.ok(qText.includes(`Not available (${expectedSummary.not_available})`));

    const tables = findElements(tree, (el) => el.type === QuestionnaireTable);
    assert.equal(tables.length, 1);
    assert.deepEqual(tables[0].props.data, questionnaire);

    const rendered = renderToStaticMarkup(tree);
    assert.ok(rendered.includes('Security facts backed by code'));
    assert.ok(rendered.includes('Filter questionnaire by status'));
  });

  it('renders BreadcrumbList JSON-LD via NonceScript with escaped HTML', () => {
    const tree = SecurityPage();
    const scripts = findElements(tree, (el) => el.type === MockNonceScript);
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0].props.type, 'application/ld+json');

    const innerHtml = scripts[0].props.dangerouslySetInnerHTML?.__html;
    assert.equal(typeof innerHtml, 'string');
    assert.ok(!innerHtml.includes('<'));
    const expectedJsonLd = schemaMod.jsonLd(
      schemaMod.breadcrumbSchema([{ name: 'GateTest', path: '/' }, { name: 'Trust', path: '/trust' }, { name: 'Security' }]),
    );
    assert.equal(innerHtml, expectedJsonLd);
    assert.equal(JSON.parse(innerHtml)['@type'], 'BreadcrumbList');
  });

  it('renders breadcrumb navigation, internal links, disclosure steps, scope lists, safe harbour, and a11y landmarks', () => {
    const tree = SecurityPage();

    const breadcrumbNavs = findElements(tree, (el) => el.type === 'nav' && el.props?.['aria-label'] === 'Breadcrumb');
    assert.equal(breadcrumbNavs.length, 1);
    const currentItems = findElements(breadcrumbNavs[0], (el) => el.type === 'li' && el.props?.['aria-current'] === 'page');
    assert.equal(currentItems.length, 1);
    assert.equal(collectText(currentItems[0]), 'Security');

    const linkHrefs = findElements(tree, (el) => el.type === MockLink).map((el) => el.props?.href);
    assert.ok(linkHrefs.includes('/'));
    assert.equal(linkHrefs.filter((h) => h === '/trust').length, 3);

    const anchorHrefs = findElements(tree, (el) => el.type === 'a').map((el) => el.props?.href);
    for (const target of ['#questionnaire', '#disclosure', '#safe-harbour', disclosureMod.SECURITY_TXT_URL]) {
      assert.ok(anchorHrefs.includes(target), `missing anchor href ${target}`);
    }
    assert.equal(anchorHrefs.filter((h) => h === expectedMailto).length, 3);

    const disclosureSection = findElements(tree, (el) => el.type === 'section' && el.props?.id === 'disclosure')[0];
    assert.ok(disclosureSection);
    const disclosureText = collectText(disclosureSection);
    assert.ok(disclosureText.includes(disclosureMod.SECURITY_CONTACT));
    for (const step of disclosureMod.RESPONSE_STEPS) {
      assert.ok(disclosureText.includes(step.when));
      assert.ok(disclosureText.includes(step.what));
    }

    const fullText = collectText(tree);
    for (const item of [...disclosureMod.REPORT_CONTENTS, ...disclosureMod.IN_SCOPE, ...disclosureMod.OUT_OF_SCOPE]) {
      assert.ok(fullText.includes(item));
    }

    const safeHarbourSection = findElements(tree, (el) => el.type === 'section' && el.props?.id === 'safe-harbour')[0];
    assert.ok(safeHarbourSection);
    assert.ok(collectText(safeHarbourSection).includes(disclosureMod.SAFE_HARBOUR));

    const h1s = findElements(tree, (el) => el.type === 'h1');
    assert.equal(h1s.length, 1);
    assert.equal(h1s[0].props.id, 'sec-h1');
    assert.equal(collectText(h1s[0]), 'Security facts backed by code');

    const headingIds = new Set(
      findElements(tree, (el) => (el.type === 'h1' || el.type === 'h2' || el.type === 'h3') && typeof el.props?.id === 'string')
        .map((el) => el.props.id),
    );
    const sections = findElements(tree, (el) => el.type === 'section');
    assert.equal(sections.length, 7);
    for (const sec of sections) {
      assert.equal(typeof sec.props?.['aria-labelledby'], 'string');
      assert.equal(headingIds.has(sec.props['aria-labelledby']), true);
    }

    const images = findElements(tree, (el) => el.type === 'img');
    assert.equal(images.length, 2);
    const hiddenImages = findElements(
      tree,
      (el, ancestors) =>
        el.type === 'img'
        && el.props?.alt === ''
        && ancestors.some((a) => a.props?.['aria-hidden'] === 'true' || a.props?.['aria-hidden'] === true),
    );
    assert.equal(hiddenImages.length, images.length);
  });
});
