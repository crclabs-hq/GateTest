'use strict';
// Shared by the webhookPayload verification tests: run the module on one source file, return the severities it
// reported ("quiet" when nothing), plus the handler wrapper and the signature header expression.
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./tmp-dir');
const WebhookPayload = require('../../src/modules/webhook-payload');

async function verdict(src, name = 'a.js') {
  const root = makeTempDir('gt-wh-ver-');
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', name), src);
    const out = [];
    await new WebhookPayload().run({ addCheck: (n, p, d = {}) => { if (p === false) out.push(d.severity); } }, { projectRoot: root });
    return out.join(',') || 'quiet';
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const handler = (body, mw = '') => `app.post('/webhook/x',${mw} async (req, res) => {\n  ${body}\n  res.sendStatus(200);\n});\n`;
const SIG = "req.headers['x-hub-signature']";

module.exports = { verdict, handler, SIG };
