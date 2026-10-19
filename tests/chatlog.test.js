// =============================================================================
// CHATLOG — chat history ships with every handoff (docs/plans/HANDOFF_CHATLOG_DESIGN_2026-10-19.md)
// =============================================================================
// Craig, 2026-10-19: "chat history should always be included for context."
// Ported from Tallrig's scripts/chatlog.test.ts. The last group is the
// enforcement: a docs/handoff/HANDOFF_*.md that names no existing CHATLOG_*.md
// turns this file red, and therefore `node scripts/run-tests.js` and the gate.
//
// Every redaction rule has a control pair: the real-shaped fake that must be
// replaced, and the look-alike beside it that must be left alone (doctrine #3).
// Fakes are assembled from pieces so this file holds no secret-shaped literal
// of its own for the secrets module to read.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  SHAPES,
  chatlogFilename,
  extractUserText,
  handoffChatlogProblems,
  parseTranscript,
  redactSecrets,
  renderChatlog,
  trimToOpening,
} = require('../scripts/lib/chatlog');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'chatlog.js');
const HANDOFF_DIR = path.join(ROOT, 'docs', 'handoff');

const j = (...parts) => parts.join('');
const rep = (s, n) => s.repeat(n);
const entry = (obj) => JSON.stringify(obj);
const userLine = (at, content, extra = {}) =>
  entry({ type: 'user', timestamp: at, message: { role: 'user', content }, ...extra });
const assistantLine = (at, content) =>
  entry({ type: 'assistant', timestamp: at, message: { role: 'assistant', content } });

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `gt-chatlog-${label}-`));
}

function loadDir(dir) {
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.md'))
    .map((name) => ({ name, content: fs.readFileSync(path.join(dir, name), 'utf8') }));
}

describe('extractUserText', () => {
  it('a plain typed message comes back verbatim', () => {
    assert.equal(extractUserText('merge 6429 when green'), 'merge 6429 when green');
  });

  it('harness bodies carry no user words', () => {
    for (const body of [
      '<session-context nonce="x">...',
      '<system-reminder>\nstuff\n</system-reminder>',
      '<task-notification>\n<status>pending</status>\n</task-notification>',
      '<cross-session-message from-session="s">hi</cross-session-message>',
      '<local-command-stdout>Set model</local-command-stdout>',
      '<command-name>/model</command-name>',
      'Stop hook feedback:\nuncommitted changes',
      'Another Claude session sent a message:\n...',
      'This session is being continued from a previous conversation',
      '[Request interrupted by user]',
      'Caveat: the messages below',
      '   ',
    ]) {
      assert.equal(extractUserText(body), null, body.slice(0, 40));
    }
  });

  it('an embedded system-reminder is stripped, the user words around it survive', () => {
    const body = '<system-reminder>harness noise</system-reminder>\nyes this goes without saying';
    assert.equal(extractUserText(body), 'yes this goes without saying');
  });

  it('a wake envelope yields the human trigger message, unescaped', () => {
    const body = [
      '<wake reason="mention">',
      '<message trigger="true" from="human" trust="principal">use &lt;b&gt; &amp; keep going</message>',
      '</wake>',
    ].join('\n');
    assert.equal(extractUserText(body), 'use <b> & keep going');
  });

  it('system and agent triggers are context, not conversation', () => {
    const body = [
      '<wake reason="spawn">',
      '<message trigger="true" from="system" role="initiator">You are a Thread Session</message>',
      '</wake>',
    ].join('\n');
    assert.equal(extractUserText(body), null);
  });
});

describe('parseTranscript', () => {
  it('classic CLI session: text blocks are the replies; tool noise is dropped', () => {
    const jsonl = [
      userLine('2026-10-13T08:19:00Z', 'merge #6427 on green'),
      assistantLine('2026-10-13T08:20:00Z', [{ type: 'thinking', thinking: 'hidden' }]),
      assistantLine('2026-10-13T08:20:30Z', [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }]),
      assistantLine('2026-10-13T08:21:00Z', [{ type: 'text', text: 'Merged at be445687.' }]),
      userLine('2026-10-13T08:22:00Z', [{ type: 'tool_result', tool_use_id: 'x', content: 'ignored' }]),
    ].join('\n');
    const { events, usedReplyTools } = parseTranscript(jsonl);
    assert.equal(usedReplyTools, false);
    assert.deepEqual(events.map((e) => e.kind), ['user', 'claude']);
    assert.equal(events[1].text, 'Merged at be445687.');
  });

  it('project-thread session: only reply tool calls reach the user', () => {
    const jsonl = [
      userLine('2026-10-19T18:00:00Z', 'status please'),
      assistantLine('2026-10-19T18:01:00Z', [
        { type: 'text', text: 'internal narration the user never sees' },
        { type: 'tool_use', name: 'mcp__hearthbot__reply', input: { text: 'PR is green and merged.' } },
      ]),
    ].join('\n');
    const { events, usedReplyTools } = parseTranscript(jsonl);
    assert.equal(usedReplyTools, true);
    assert.equal(events.length, 2);
    assert.equal(events[1].text, 'PR is green and merged.');
  });

  it('back-to-back Claude text blocks coalesce; a user message between them breaks the run', () => {
    const jsonl = [
      assistantLine('2026-10-13T09:00:00Z', [{ type: 'text', text: 'First.' }]),
      assistantLine('2026-10-13T09:00:30Z', [{ type: 'text', text: 'Second.' }]),
      userLine('2026-10-13T09:00:40Z', 'ok'),
      assistantLine('2026-10-13T09:00:50Z', [{ type: 'text', text: 'Third.' }]),
    ].join('\n');
    const { events } = parseTranscript(jsonl);
    assert.deepEqual(events.map((e) => e.text), ['First.\n\nSecond.', 'ok', 'Third.']);
  });

  it('a torn final line (live transcript) is skipped, not fatal', () => {
    const jsonl = `${userLine('2026-10-13T08:19:00Z', 'hello')}\n{"type":"user","mess`;
    assert.equal(parseTranscript(jsonl).events.length, 1);
  });

  it('isMeta and sidechain entries are not the conversation; the real message beside them is', () => {
    const jsonl = [
      userLine('2026-10-04T17:02:51Z', 'Continue from where you left off.', { isMeta: true }),
      userLine('2026-10-04T17:03:00Z', 'subagent chatter', { isSidechain: true }),
      userLine('2026-10-04T17:04:00Z', [
        { type: 'text', text: '<system-reminder>harness</system-reminder>' },
        { type: 'text', text: 'carry on with the bot ports' },
      ]),
    ].join('\n');
    const { events } = parseTranscript(jsonl);
    assert.deepEqual(events.map((e) => e.text), ['carry on with the bot ports']);
  });
});

describe('redaction: every rule fires on a real-shaped fake and stays quiet on its look-alike', () => {
  const fake = (parts) => j(...parts);
  const hex32 = rep('0123456789abcdef', 2);
  const pairs = [
    // [id, fake, look-alike that must survive]
    ['anthropic', fake(['sk', '-ant-', rep('a0', 10)]), 'sk-ant-abc'],
    ['gluecron-deploy-token', fake(['gc', 'dt_', hex32]), 'the gcdt_ prefix'],
    ['gluecron-repo-token', fake(['gc', 'ft_', hex32]), 'gcft_x'],
    ['gatetest-mcp-key', fake(['gt', 'mcp_', hex32]), 'gtmcp_ keys are emailed'],
    ['github-pat', fake(['gh', 'p_', rep('A1', 18)]), 'ghp_short'],
    ['github-oauth', fake(['gh', 'o_', rep('B2', 18)]), 'gho_short'],
    ['github-fine-grained', fake(['github', '_pat_', rep('C3', 11)]), 'github_pat_ is the prefix'],
    ['openai-stripe', fake(['sk', '-', rep('d4', 16)]), 'sk-learn-pipeline'],
    ['stripe-live', fake(['sk', '_live_', rep('e5', 12)]), 'sk_live_key'],
    ['slack', fake(['xo', 'xb-', '1234567890']), 'xoxb-1'],
    ['aws-access-key', fake(['AK', 'IA', 'ABCDEFGHIJKLMNOP']), 'AKIA1234'],
    ['private-key', fake(['-----BEGIN RSA ', 'PRIVATE KEY-----']), '-----BEGIN CERTIFICATE-----'],
    ['database-url', fake(['post', 'gres://', 'user:pw@db.internal/app']), 'redis://x'],
  ];

  for (const [id, secret, lookalike] of pairs) {
    it(`${id}: fires on the fake, quiet on "${lookalike}"`, () => {
      const out = redactSecrets(`before ${secret} after`);
      assert.ok(out.includes(`[redacted:${id}]`), out);
      assert.ok(!out.includes(secret), 'the secret survived');
      assert.ok(out.startsWith('before ') && out.endsWith(' after'));
      assert.equal(redactSecrets(lookalike), lookalike);
    });
  }

  it('the table pins one row per shape id (no shape without a pair above)', () => {
    assert.deepEqual(
      SHAPES.map((s) => s.id).sort(),
      pairs.map((p) => p[0]).sort(),
    );
  });

  it('hex run: 64 hex chars (a pasted CRON_SECRET) fire; a 12-char short sha and 31 hex stay', () => {
    const cron = rep('9f3a', 16);
    assert.equal(cron.length, 64);
    assert.equal(redactSecrets(`value ${cron} end`), 'value [redacted:hex-secret] end');
    assert.equal(redactSecrets('merged at be445687a1c2'), 'merged at be445687a1c2');
    assert.equal(redactSecrets(rep('a', 31)), rep('a', 31));
    assert.equal(redactSecrets(rep('a', 32)), '[redacted:hex-secret]');
    assert.equal(redactSecrets('uuid 9473100d-0b5d-59c9-a192-0e492a7dafab'), 'uuid 9473100d-0b5d-59c9-a192-0e492a7dafab');
  });

  it('NAME=value: name kept, value redacted, for bare and quoted values', () => {
    assert.equal(redactSecrets('CRON_SECRET=hunter2hunter2'), 'CRON_SECRET=[redacted:env-value]');
    assert.equal(redactSecrets('export API_TOKEN="two words"'), 'export API_TOKEN=[redacted:env-value]');
    assert.equal(redactSecrets('db_password = "p w"'), 'db_password = [redacted:env-value]');
    assert.equal(redactSecrets("RESEND_API_KEY='re_abc'"), 'RESEND_API_KEY=[redacted:env-value]');
    assert.equal(redactSecrets('line one\nMY_PASS=zzz\nline three'), 'line one\nMY_PASS=[redacted:env-value]\nline three');
  });

  it('NAME=value look-alikes stay: prose, comparisons, empty values, grep patterns, other names', () => {
    for (const quiet of [
      'rotate the SECRET before friday',
      'if (token === other) return',
      'token !== other',
      'KEY=',
      "grep '^CRON_SECRET=' /opt/app/.env.local | cut -d= -f2-",
      'a=$(grep ^CRON_SECRET= /opt/app/.env.local)',
      'PORT=3000',
      'NODE_ENV=production',
    ]) {
      assert.equal(redactSecrets(quiet), quiet);
    }
  });

  it('is idempotent: a redacted value is not re-wrapped, and redacting twice changes nothing', () => {
    const cron = rep('9f3a', 16);
    const once = redactSecrets(`CRON_SECRET=${cron}`);
    assert.equal(once, 'CRON_SECRET=[redacted:hex-secret]');
    assert.equal(redactSecrets(once), once);
    const mixed = redactSecrets(`x ${j('sk', '-ant-', rep('a0', 10))} API_KEY=abc`);
    assert.equal(redactSecrets(mixed), mixed);
  });

  it('a secret straddling the length cap is redacted before the cut, never half-left', () => {
    const cron = rep('9f3a', 16);
    const events = [{ kind: 'user', at: '2026-10-19T10:00:00Z', text: `${rep('z', 5990)} ${cron}` }];
    const md = renderChatlog(
      { platform: 'GateTest', account: 'a', userName: 'Craig', sessionIds: ['s'] },
      events,
    );
    assert.ok(!/[0-9a-f]{8,}/i.test(md.replace(/[0-9a-f]{8}-[0-9a-f-]+/g, '')), 'hex fragment survived the cut');
  });

  it('trimToOpening cuts at a boundary and marks the cut', () => {
    const text = `${rep('a', 100)}.\n${rep('b', 100)}`;
    const out = trimToOpening(text, 120);
    assert.ok(out.endsWith('…'));
    assert.ok(out.length < text.length);
    assert.equal(trimToOpening('short', 120), 'short');
  });
});

describe('naming and rendering', () => {
  const events = [
    { kind: 'user', at: '2026-10-13T08:19:00Z', text: 'merge it' },
    { kind: 'claude', at: '2026-10-18T21:05:00Z', text: 'Done.' },
  ];

  it('filename follows the committed convention (same month, one day, cross-month, odd account)', () => {
    assert.equal(chatlogFilename(events, 'ccantyusa@gmail.com', '2026-10-19'), 'CHATLOG_2026-10-13_to_18_ccantyusa.md');
    assert.equal(chatlogFilename([events[0]], 'a@b.c', '2026-10-19'), 'CHATLOG_2026-10-13_a.md');
    const cross = [
      { kind: 'user', at: '2026-10-30T08:00:00Z', text: 'x' },
      { kind: 'user', at: '2026-11-02T08:00:00Z', text: 'y' },
    ];
    assert.equal(chatlogFilename(cross, 'a@b.c', '2026-11-02'), 'CHATLOG_2026-10-30_to_2026-11-02_a.md');
    assert.equal(chatlogFilename(events, '../../etc/x', '2026-10-19'), 'CHATLOG_2026-10-13_to_18_.._.._etc_x.md');
    assert.equal(chatlogFilename([], 'a', '2026-10-19'), 'CHATLOG_2026-10-19_a.md');
  });

  it('the rendered log carries header, speakers, timestamps and trims Claude, not the user', () => {
    const long = `${rep('x', 800)}.\n${rep('y', 800)}`;
    const md = renderChatlog(
      { platform: 'GateTest', account: 'ccantynz', userName: 'Craig', sessionIds: ['s1'] },
      [
        { kind: 'user', at: '2026-10-13T08:19:00Z', text: long },
        { kind: 'claude', at: '2026-10-18T21:05:00Z', text: long },
      ],
    );
    assert.ok(md.includes('# Chat log: ccantynz session, 2026-10-13 → 10-18 (GateTest)'));
    assert.ok(md.includes('### Craig — 2026-10-13 08:19Z'));
    assert.ok(md.includes('### Claude — 2026-10-18 21:05Z'));
    assert.ok(md.includes(rep('y', 800)), 'user message must be verbatim');
    const claudePart = md.split('### Claude')[1];
    assert.ok(!claudePart.includes(rep('y', 800)), 'Claude reply must be cut');
  });
});

describe('the CLI never reports success for doing nothing', () => {
  const run = (args, home) =>
    spawnSync(process.execPath, [CLI, ...args], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
    });

  const transcript = (dir, lines) => {
    const p = path.join(dir, 'sess-1.jsonl');
    fs.writeFileSync(p, `${lines.join('\n')}\n`);
    return p;
  };

  it('no transcript anywhere: exit 1 with a named error, no file', () => {
    const home = tmpDir('empty');
    const out = path.join(home, 'out.md');
    const r = run(['--account', 'x', '--out', out], home);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no transcript found/);
    assert.equal(fs.existsSync(out), false);
  });

  it('a transcript with no conversation (harness only): exit 1, no file', () => {
    const home = tmpDir('harness');
    const t = transcript(home, [userLine('2026-10-19T10:00:00Z', '<system-reminder>x</system-reminder>')]);
    const out = path.join(home, 'out.md');
    const r = run(['--account', 'x', '--transcript', t, '--out', out], home);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no conversation/);
    assert.equal(fs.existsSync(out), false);
  });

  it('a transcript path that does not exist: exit 1, named', () => {
    const home = tmpDir('missing');
    const r = run(['--account', 'x', '--transcript', path.join(home, 'nope.jsonl')], home);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /cannot read transcript/);
  });

  it('bad arguments are refused, not ignored', () => {
    const home = tmpDir('args');
    assert.equal(run(['--bogus'], home).status, 1);
    assert.equal(run(['--account'], home).status, 1);
    const t = transcript(home, [userLine('2026-10-19T10:00:00Z', 'hi')]);
    const bad = run(['--account', 'x', '--transcript', t, '--max-claude', 'lots'], home);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /max-claude/);
  });

  it('missing --account is refused while LEDGER.json has no accounts.current', () => {
    const ledger = JSON.parse(fs.readFileSync(path.join(HANDOFF_DIR, 'LEDGER.json'), 'utf8'));
    if (ledger.accounts && ledger.accounts.current) return; // the ledger now supplies one
    const home = tmpDir('noacct');
    const t = transcript(home, [userLine('2026-10-19T10:00:00Z', 'hi')]);
    const r = run(['--transcript', t, '--stdout'], home);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--account is required/);
  });

  it('happy path: writes the named file, redacted, and discovers the newest transcript from HOME', () => {
    const home = tmpDir('happy');
    const cron = rep('9f3a', 16);
    const proj = path.join(home, '.claude', 'projects', 'some-project');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(
      path.join(proj, 'abc.jsonl'),
      [
        userLine('2026-10-19T10:00:00Z', `my CRON_SECRET=${cron} and ${cron}`),
        assistantLine('2026-10-19T10:01:00Z', [{ type: 'text', text: 'Rotate it.' }]),
      ].join('\n'),
    );
    const out = path.join(home, 'out', 'log.md');
    const r = run(['--account', 'ccantynz', '--out', out], home);
    assert.equal(r.status, 0, r.stderr);
    const md = fs.readFileSync(out, 'utf8');
    assert.ok(md.includes('### Craig — 2026-10-19 10:00Z'));
    assert.ok(md.includes('CRON_SECRET=[redacted:hex-secret]'));
    assert.ok(!md.includes(cron));
    assert.ok(md.includes('Rotate it.'));
  });

  it('--stdout prints and writes no file', () => {
    const home = tmpDir('stdout');
    const t = transcript(home, [userLine('2026-10-19T10:00:00Z', 'hello there')]);
    const r = run(['--account', 'x', '--transcript', t, '--stdout'], home);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('hello there'));
  });
});

describe('the pairing gate: no handoff without its chat log', () => {
  it('fixture, good pair: passes', () => {
    const dir = tmpDir('good');
    fs.writeFileSync(path.join(dir, 'HANDOFF_2026-10-20_to_x.md'), 'read CHATLOG_2026-10-20_x.md first');
    fs.writeFileSync(path.join(dir, 'CHATLOG_2026-10-20_x.md'), '# log');
    assert.deepEqual(handoffChatlogProblems(loadDir(dir)), []);
  });

  it('fixture, HANDOFF naming no chat log: a problem', () => {
    const dir = tmpDir('unpaired');
    fs.writeFileSync(path.join(dir, 'HANDOFF_2026-10-20_to_x.md'), 'state only, no conversation');
    const problems = handoffChatlogProblems(loadDir(dir));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /names no CHATLOG/);
  });

  it('fixture, dangling chat-log link: a problem', () => {
    const dir = tmpDir('dangling');
    fs.writeFileSync(path.join(dir, 'HANDOFF_2026-10-20_to_x.md'), 'read CHATLOG_2026-10-21_x.md.');
    fs.writeFileSync(path.join(dir, 'CHATLOG_2026-10-20_x.md'), '# a different log');
    const problems = handoffChatlogProblems(loadDir(dir));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /does not exist/);
  });

  it('non-HANDOFF files (ACCOUNT_HANDOFF.md, the ledger) are not held to the rule', () => {
    assert.deepEqual(
      handoffChatlogProblems([{ name: 'ACCOUNT_HANDOFF.md', content: 'no link' }]),
      [],
    );
  });

  it('the real docs/handoff/ directory passes (vacuous while no HANDOFF_*.md exists, armed for the day one does)', () => {
    assert.deepEqual(handoffChatlogProblems(loadDir(HANDOFF_DIR)), []);
  });

  it('every committed chat log is a fixed point of the redactor (no secret shape survived)', () => {
    const logs = fs.readdirSync(HANDOFF_DIR).filter((n) => /^CHATLOG_.*\.md$/.test(n));
    assert.ok(logs.length >= 1, 'the first chat log must be committed');
    for (const name of logs) {
      const text = fs.readFileSync(path.join(HANDOFF_DIR, name), 'utf8');
      assert.equal(redactSecrets(text), text, `${name} still holds something the redactor would remove`);
    }
  });
});
