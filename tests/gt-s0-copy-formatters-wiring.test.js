'use strict';

/**
 * [GT-S.0] Control pairs and wiring verification for website/app/lib/copy-formatters.js
 * wired into FindingsPanel.tsx and LiveScanTerminal.tsx via CopyButton.tsx.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const {
  formatFindingsAsMarkdown,
  formatFindingAsLine,
  formatScanTranscript,
  defaultPrefixFor,
} = require(path.join(ROOT, 'website', 'app', 'lib', 'copy-formatters.js'));

const { loadComponent, render, React } = require('./helpers/render-tsx');

const COLOR_LITERAL_RE = /(?<!&)#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![\w-])|rgba?\(|hsla?\(/;

describe('GT-S.0 formatFindingsAsMarkdown control pairs', () => {
  it('POSITIVE: formats populated findings with filtered totalCount, repoUrl, and severity', () => {
    const out = formatFindingsAsMarkdown({
      findings: [
        { severity: 'error', module: 'secrets', file: 'src/auth.ts', line: 42, message: 'hardcoded token' },
        { severity: 'info', module: 'docs', file: 'README.md', line: null, message: 'missing setup section' },
      ],
      totalCount: 9,
      repoUrl: 'https://github.com/acme/web',
    });
    assert.match(out, /^# GateTest findings — 2 of 9\nRepo: https:\/\/github\.com\/acme\/web\n\n/);
    assert.match(out, /- \[ \] \*\*ERROR\*\* `secrets` `src\/auth\.ts:42` — hardcoded token/);
    assert.match(out, /- \[ \] \*\*INFO\*\* `docs` `README\.md` — missing setup section/);
  });

  it('NEGATIVE: returns empty string for empty, missing, or all-nullish arrays', () => {
    assert.equal(formatFindingsAsMarkdown({ findings: [] }), '');
    assert.equal(formatFindingsAsMarkdown({ findings: [null, undefined], totalCount: 2, repoUrl: 'https://github.com/a/b' }), '');
    assert.equal(formatFindingsAsMarkdown(null), '');
  });

  it('counts only valid non-nullish findings in headerCount and emits matching checklist rows', () => {
    const validFinding = { severity: 'error', module: 'secrets', file: 'src/auth.ts', line: 42, message: 'hardcoded token' };
    const unfiltered = formatFindingsAsMarkdown({ findings: [validFinding, null, undefined] });
    assert.match(unfiltered, /^# GateTest findings — 1\n\n- \[ \] \*\*ERROR\*\* `secrets` `src\/auth\.ts:42` — hardcoded token$/);
    const filtered = formatFindingsAsMarkdown({ findings: [validFinding, null], totalCount: 2 });
    assert.match(filtered, /^# GateTest findings — 1 of 2\n\n- \[ \] \*\*ERROR\*\* `secrets` `src\/auth\.ts:42` — hardcoded token$/);
  });

  it('escapes backticks in paths/modules and collapses newlines to prevent markdown breakout', () => {
    const out = formatFindingsAsMarkdown({
      findings: [
        {
          severity: 'warning',
          module: 'lint`rule',
          file: 'src/`weird`.ts',
          line: 7,
          message: 'line one\n# injected heading\r\n- fake item',
        },
      ],
      repoUrl: 'https://github.com/acme/app\nInjected: line',
      title: 'Sweep\nInjected',
    });
    assert.match(out, /^# Sweep Injected\nRepo: https:\/\/github\.com\/acme\/app Injected: line\n\n/);
    assert.match(out, /``lint`rule``/);
    assert.match(out, /``src\/`weird`\.ts:7``/);
    assert.match(out, /— line one # injected heading - fake item$/);
    assert.equal(out.split('\n').length, 4, 'checklist output must not break into extra markdown lines');
  });

  it('formatFindingAsLine collapses embedded newlines into a single line', () => {
    const out = formatFindingAsLine({
      severity: 'error',
      module: 'xss',
      file: 'src/view.tsx',
      line: 19,
      message: 'first\nsecond',
    });
    assert.equal(out, '[ERROR] xss src/view.tsx:19 — first second');
  });

  it('ignores non-finite or smaller totalCount values (never emits "2 of 1" or "1 of NaN")', () => {
    const two = [
      { severity: 'error', module: 'lint', file: 'a.ts', line: 1, message: 'one' },
      { severity: 'warning', module: 'lint', file: 'b.ts', line: 2, message: 'two' },
    ];
    for (const badTotal of [1, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const out = formatFindingsAsMarkdown({ findings: two, totalCount: badTotal });
      assert.match(out, /^# GateTest findings — 2\n/, `badTotal=${String(badTotal)} must not emit "of"`);
      assert.doesNotMatch(out, /of/);
    }
    const filtered = formatFindingsAsMarkdown({ findings: two, totalCount: 5 });
    assert.match(filtered, /^# GateTest findings — 2 of 5\n/);
  });

  it('normalizes whitespace-only module/file and newline-suffixed file before formatting', () => {
    const md = formatFindingsAsMarkdown({
      findings: [
        { severity: 'error', module: '  \n\t ', file: '   \r\n ', line: 10, message: 'blank loc' },
        { severity: 'warning', module: 'secrets\n', file: 'src/a.ts\r\n', line: 42, message: 'clean loc' },
      ],
    });
    assert.match(md, /- \[ \] \*\*ERROR\*\* `unknown` — blank loc/);
    assert.doesNotMatch(md, /`:10`|``/);
    assert.match(md, /- \[ \] \*\*WARNING\*\* `secrets` `src\/a\.ts:42` — clean loc/);

    const blankLine = formatFindingAsLine({ severity: 'error', module: '  ', file: ' \n ', line: 10, message: 'blank' });
    assert.equal(blankLine, '[ERROR] unknown — blank');
    const cleanLine = formatFindingAsLine({ severity: 'warning', module: 'lint\n', file: 'src/a.ts\n', line: 42, message: 'ok' });
    assert.equal(cleanLine, '[WARNING] lint src/a.ts:42 — ok');
  });
});

describe('GT-S.0 formatScanTranscript control pairs', () => {
  const terminalPrefix = (type) => {
    switch (type) {
      case 'module-fail': return '  ✗ ';
      case 'issue': return '    → ';
      case 'error': return '  ✗ ';
      default: return '  ';
    }
  };

  it('POSITIVE: formats LiveScanTerminal log shapes with command header and clean leading-newline gate line', () => {
    const out = formatScanTranscript({
      command: 'gatetest --suite full acme/web',
      prefixFor: terminalPrefix,
      logs: [
        { type: 'info', message: 'GATETEST — Scanning acme/web' },
        { type: 'module-fail', message: 'secrets — 1 issue found' },
        { type: 'issue', message: 'src/env.ts:4 exposed key' },
        { type: 'complete', message: '\nGATE: ISSUES FOUND (1.2s)' },
      ],
    });
    assert.equal(
      out,
      [
        '# gatetest --suite full acme/web',
        '',
        '  GATETEST — Scanning acme/web',
        '  ✗ secrets — 1 issue found',
        '    → src/env.ts:4 exposed key',
        '',
        '  GATE: ISSUES FOUND (1.2s)',
      ].join('\n')
    );
  });

  it('NEGATIVE: returns empty string for empty or all-nullish logs even when command is set', () => {
    assert.equal(formatScanTranscript({ logs: [], command: 'gatetest --suite full acme/web' }), '');
    assert.equal(formatScanTranscript({ logs: [null, undefined], command: 'gatetest --suite full acme/web' }), '');
    assert.equal(formatScanTranscript(undefined), '');
  });

  it('falls back to defaultPrefixFor when prefixFor is omitted or non-function and sanitizes command newlines', () => {
    const out = formatScanTranscript({
      command: 'gatetest --suite quick\nacme/web',
      prefixFor: null,
      logs: [{ type: 'error', message: 'request failed' }],
    });
    assert.equal(out, `# gatetest --suite quick acme/web\n\n${defaultPrefixFor('error')}request failed`);
  });

  it('coerces nullish custom prefixFor returns to empty string and strips leading CRLF runs cleanly', () => {
    const out = formatScanTranscript({
      prefixFor: (type) => (type === 'missing' ? undefined : type === 'nil' ? null : '[OK] '),
      logs: [
        { type: 'missing', message: 'first line' },
        { type: 'nil', message: 'second line' },
        { type: 'ok', message: '\r\n\r\nGATE: PASSED' },
      ],
    });
    assert.equal(out, 'first line\nsecond line\n\n[OK] GATE: PASSED');
    assert.doesNotMatch(out, /undefined|null|\r/);
  });
});

describe('GT-S.0 static wiring, accessibility, lifecycle cleanup, and token hygiene', () => {
  const findingsSrc = read('website/app/components/FindingsPanel.tsx');
  const terminalSrc = read('website/app/components/LiveScanTerminal.tsx');
  const copyBtnSrc = read('website/app/components/CopyButton.tsx');
  const formattersSrc = read('website/app/lib/copy-formatters.js');

  it('FindingsPanel imports and calls formatFindingsAsMarkdown with totalCount, repoUrl, and publicModuleName', () => {
    assert.match(findingsSrc, /import\s*\{\s*formatFindingsAsMarkdown\s*\}\s*from\s*["']@\/app\/lib\/copy-formatters["']/);
    assert.match(findingsSrc, /formatFindingsAsMarkdown\(\{/);
    assert.match(findingsSrc, /totalCount:\s*findings\.length/);
    assert.match(findingsSrc, /module:\s*publicModuleName\(f\.module\)/);
    assert.match(findingsSrc, /buttonText="Copy markdown"/);
    assert.match(findingsSrc, /rows\.length > 0 &&/);
  });

  it('LiveScanTerminal imports and calls formatScanTranscript with logs, command, and prefixFor without setTimeout', () => {
    assert.match(terminalSrc, /import\s*\{\s*formatScanTranscript\s*\}\s*from\s*["']@\/app\/lib\/copy-formatters["']/);
    assert.match(terminalSrc, /formatScanTranscript\(\{\s*logs,\s*command:\s*commandLine,\s*prefixFor:\s*getPrefix\s*\}\)/);
    assert.match(terminalSrc, /buttonText="Copy log"/);
    assert.match(terminalSrc, /logs\.length > 0 &&/);
    assert.doesNotMatch(terminalSrc, /\bsetTimeout\(/, 'LiveScanTerminal must delegate feedback timer cleanup to CopyButton');
  });

  it('CopyButton cleans up feedback timer on unmount, guards async unmount, and exposes accessible report button', () => {
    assert.match(copyBtnSrc, /return\s*\(\)\s*=>\s*clearTimeout\(t\)/);
    assert.match(copyBtnSrc, /mountedRef\.current\s*=\s*false/);
    assert.match(copyBtnSrc, /variant === "report"/);
    assert.match(copyBtnSrc, /aria-label=\{aria\}/);
    assert.match(copyBtnSrc, /\$\{label\} copy blocked/);
    assert.match(copyBtnSrc, /state === "error" \? "Blocked" : \(buttonText \|\| "Copy"\)/);
    assert.match(copyBtnSrc, /minHeight:\s*32,\s*minWidth:\s*32/);
  });

  it('touched components and formatter carry zero hardcoded colour literals', () => {
    for (const [name, src] of [
      ['FindingsPanel.tsx', findingsSrc],
      ['LiveScanTerminal.tsx', terminalSrc],
      ['CopyButton.tsx', copyBtnSrc],
      ['copy-formatters.js', formattersSrc],
    ]) {
      assert.doesNotMatch(src, COLOR_LITERAL_RE, `${name} must not introduce hardcoded colour literals`);
    }
  });
});

describe('GT-S.0 rendered component control pairs', () => {
  const FindingsPanel = loadComponent('app/components/FindingsPanel.tsx').default;
  const LiveScanTerminal = loadComponent('app/components/LiveScanTerminal.tsx').default;

  it('POSITIVE: FindingsPanel renders accessible Copy markdown button when visible findings exist', () => {
    const html = render(React.createElement(FindingsPanel, {
      repoUrl: 'https://github.com/acme/web',
      modules: [
        {
          name: 'secrets',
          status: 'failed',
          checks: 1,
          issues: 2,
          duration: 120,
          details: [
            'error: src/a.ts:10 hardcoded token',
            'error: src/b.ts:20 leaked secret',
          ],
        },
      ],
    }));
    assert.match(html, /Copy markdown/);
    assert.match(html, /aria-label="Copy 2 visible findings as markdown"/);
  });

  it('NEGATIVE: FindingsPanel omits Copy markdown when there are zero findings', () => {
    const html = render(React.createElement(FindingsPanel, {
      repoUrl: 'https://github.com/acme/web',
      modules: [
        { name: 'secrets', status: 'passed', checks: 1, issues: 0, duration: 50, details: [] },
      ],
    }));
    assert.doesNotMatch(html, /Copy markdown/);
  });

  it('NEGATIVE: LiveScanTerminal omits Copy log on initial empty log state', () => {
    const html = render(React.createElement(LiveScanTerminal, {
      repoUrl: 'https://github.com/acme/web',
      tier: 'quick',
      onComplete: () => {},
      onError: () => {},
    }));
    assert.doesNotMatch(html, /Copy log/);
    assert.match(html, /gatetest --suite quick acme\/web/);
  });
});
