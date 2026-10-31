#!/usr/bin/env node
'use strict';
/**
 * Master-key sweep for the kept previous versions of secrets
 * (docs/ops/secrets-panel.md "Rotating the master key"). Run ON THE BOX after
 * scripts/ops/secrets-rekey.js, with the same environment:
 *
 *   cd /opt/gatetest
 *   node scripts/ops/secrets-history-rekey.js           # dry run
 *   APPLY=1 node scripts/ops/secrets-history-rekey.js   # re-encrypt them
 *
 * Moves every kept version (platform_secret_history) onto the write key and the
 * name-and-key-version-bound v2 envelope, so a version stays restorable after
 * the old master key is retired. Prints names, ids and outcomes only.
 */

const path = require('path');
const { LIB, bootEnv, openScriptStore, isApply } = require('./secrets-common');

const { loadKeyring } = require(path.join(LIB, 'secrets', 'crypto.js'));
const { planHistoryRekey, rekeyHistoryRow } = require(path.join(LIB, 'secrets', 'history-rekey.js'));

async function main() {
  const apply = isApply();
  const { env } = bootEnv();
  const keyring = loadKeyring(env, { exampleFiles: [path.join(LIB, '..', '..', '.env.example')] });
  const { adapter } = openScriptStore();
  const plan = planHistoryRekey(await adapter.allHistory(), keyring);
  console.log(`[secrets-history-rekey] target version ${keyring.writeVersion}; ${plan.length} kept version(s) to move`);
  const counts = {};
  for (const item of plan) {
    const outcome = await rekeyHistoryRow(adapter, keyring, item, apply);
    counts[outcome] = (counts[outcome] || 0) + 1;
    console.log(`${item.name.padEnd(36)} #${item.id} ${item.from} -> ${keyring.writeVersion}  ${outcome}`);
  }
  console.log(`[secrets-history-rekey] ${apply ? 'APPLIED' : 'dry run — set APPLY=1 to write'}: ${JSON.stringify(counts)}`);
  if (counts['key-not-loaded'] || counts['decrypt-failed']) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[secrets-history-rekey] failed: ${err && (err.reason || err.message)}`);
    process.exit(1);
  });
}
