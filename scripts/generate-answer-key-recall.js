#!/usr/bin/env node
'use strict';
/** Generate `website/app/data/answer-key-recall.json` from `reliability-corpus/answer-keys/` (GT-F.323, ADR-034). */

const fs = require('fs');
const path = require('path');
const { loadAnswerKeyRecall, auditAnswerKeyRecallHonesty, formatAnswerKeyRecallJson } = require('../src/core/public-precision-page-data');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_IN = path.join(ROOT, 'reliability-corpus', 'answer-keys');
const DEFAULT_OUT = path.join(ROOT, 'website', 'app', 'data', 'answer-key-recall.json');

function generateAnswerKeyRecallFile(inDir = DEFAULT_IN, outFile = DEFAULT_OUT) {
  const data = loadAnswerKeyRecall(inDir);
  const audit = auditAnswerKeyRecallHonesty(data);
  if (data.status !== 'PASSED' || audit.status !== 'PASSED') return { ok: false, data, audit };
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, formatAnswerKeyRecallJson(data), 'utf8');
  return { ok: true, data, audit, outFile };
}

if (require.main === module) {
  const res = generateAnswerKeyRecallFile();
  if (!res.ok) { process.stderr.write(`generate-answer-key-recall: ${res.audit.status}\n`); process.exit(res.audit.status === 'BLOCKED' ? 1 : 2); }
  process.stdout.write(`Wrote ${path.relative(ROOT, res.outFile)} (${res.data.datasets.length} datasets, ${res.data.classes.length} classes)\n`);
}
module.exports = { DEFAULT_IN, DEFAULT_OUT, generateAnswerKeyRecallFile };
