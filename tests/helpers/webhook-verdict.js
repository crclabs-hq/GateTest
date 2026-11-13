'use strict';
// Shared by the webhookPayload verification tests: run the module on one source file, return the severities it
// reported ("quiet" when nothing), plus the handler wrapper and the signature header expression.
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./tmp-dir');
const WebhookPayload = require('../../src/modules/webhook-payload');

/** { findings: [severity], notChecked: [message] } for one source file. `config` is merged into the module config. */
async function scan(src, name = 'a.js', config = {}) {
  const root = makeTempDir('gt-wh-ver-');
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', name), src);
    const out = { findings: [], notChecked: [] };
    await new WebhookPayload().run({ addCheck: (n, p, d = {}) => { if (p === false) out.findings.push(d.severity); else if (d.notChecked) out.notChecked.push(d.message); } }, { projectRoot: root, ...config });
    return out;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The severities it reported, comma-joined ("quiet" when nothing; a not-checked handler also reads "quiet": use scan() to see it). */
async function verdict(src, name = 'a.js') {
  return (await scan(src, name)).findings.join(',') || 'quiet';
}
const handler = (body, mw = '') => `app.post('/webhook/x',${mw} async (req, res) => {\n  ${body}\n  res.sendStatus(200);\n});\n`;
const SIG = "req.headers['x-hub-signature']";

module.exports = { verdict, scan, handler, SIG };
