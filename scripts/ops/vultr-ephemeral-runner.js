#!/usr/bin/env node
'use strict';
/**
 * GateTest standalone Vultr ephemeral runner CLI (GT-F.149 Option 1).
 *
 * Subcommands:
 *   plans        List approved >=4 GB plans and hourly/monthly USD estimates.
 *   bake-guide   Print the one-time Vultr snapshot bake instructions (~$1/mo).
 *   up           Spin up an ephemeral runner from GATETEST_VULTR_SNAPSHOT_ID (--dry-run supported).
 *   status       List running gatetest-ephemeral-ci instances with age and accrued cost.
 *   down         Destroy (--id <id> or --all) gatetest-ephemeral-ci instances (stops billing).
 *   reap         Destroy gatetest-ephemeral-ci instances older than --max-age-min (default 120).
 *
 * Three-state honesty: exits 2 (NOT CHECKED) when GATETEST_VULTR_API_KEY is missing.
 */

const lib = require('./vultr-ephemeral-runner-lib');

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { flags._.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[a.slice(2)] = argv[++i];
    } else {
      flags[a.slice(2)] = true;
    }
  }
  return flags;
}

function notChecked(reason) {
  return { exitCode: 2, result: { status: 'NOT CHECKED', reason } };
}

async function runCli(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const [cmd = 'help', ...rest] = argv;
  const flags = parseFlags(rest);
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();

  if (cmd === 'plans') {
    return {
      exitCode: 0,
      result: { status: 'OK', defaultPlan: lib.DEFAULT_PLAN, requiredTag: lib.REQUIRED_TAG, plans: lib.APPROVED_PLANS },
    };
  }

  if (cmd === 'bake-guide') {
    return {
      exitCode: 0,
      result: {
        status: 'OK',
        summary: 'One-time GateTest Vultr snapshot bake (~$1/mo idle storage; $0/hr until spun up)',
        steps: [
          '1. In your GateTest Vultr sub-account, create one temporary Ubuntu 24.04 instance (vhp-4c-8gb-amd, Sydney/syd, backups OFF).',
          '2. Run infra/ci-runner/bootstrap.sh on it with your runner hostname and allowlisted IP (do NOT register a token yet).',
          '3. Clear any transient state (`rm -f /var/lib/gatetest-ci/state/registration.json`), take a Vultr Snapshot, and record its UUID as GATETEST_VULTR_SNAPSHOT_ID.',
          '4. DESTROY the temporary build instance immediately so only the ~$1/mo snapshot remains.',
          '5. Use `node scripts/ops/vultr-ephemeral-runner.js up` before urgent fixes or waves, and `down --all` (or scheduled `reap`) when done.',
        ],
      },
    };
  }

  if (cmd === 'up') {
    const snapshotId = flags.snapshot || env.GATETEST_VULTR_SNAPSHOT_ID || '';
    const plan = flags.plan || env.GATETEST_VULTR_PLAN || lib.DEFAULT_PLAN;
    const region = flags.region || env.GATETEST_VULTR_REGION || lib.DEFAULT_REGION;
    const idleMin = flags['idle-min'] ?? env.GATETEST_VULTR_IDLE_MIN ?? lib.DEFAULT_IDLE_MIN;
    const maxAgeMin = flags['max-age-min'] ?? env.GATETEST_VULTR_MAX_AGE_MIN ?? lib.DEFAULT_MAX_AGE_MIN;
    const sshRaw = flags['ssh-key-id'] || env.GATETEST_VULTR_SSH_KEY_ID || '';
    const sshKeyIds = sshRaw ? String(sshRaw).split(',').map((s) => s.trim()).filter(Boolean) : [];
    const { payload, planSpec } = lib.buildCreateInstancePayload({
      snapshotId, plan, region, label: flags.label, sshKeyIds, idleMin, maxAgeMin,
    });
    if (flags['dry-run']) {
      return {
        exitCode: 0,
        result: { status: 'DRY_RUN', plan, hourlyUsd: planSpec.hourlyUsd, payload },
      };
    }
    const apiKey = env.GATETEST_VULTR_API_KEY;
    if (!apiKey) return notChecked('GATETEST_VULTR_API_KEY is not set (use --dry-run to preview payload)');
    const client = deps.client || lib.createVultrClient({ apiKey, baseUrl: env.GATETEST_VULTR_API_BASE, fetchImpl: deps.fetchImpl });
    const instance = await client.createInstance(payload);
    return {
      exitCode: 0,
      result: {
        status: 'CREATED',
        id: instance && instance.id,
        label: instance && instance.label,
        region,
        plan,
        hourlyUsd: planSpec.hourlyUsd,
        backups: 'disabled',
        requiredTag: lib.REQUIRED_TAG,
      },
    };
  }

  const apiKey = env.GATETEST_VULTR_API_KEY;
  if (['status', 'down', 'reap'].includes(cmd)) {
    if (!apiKey && !deps.client) return notChecked('GATETEST_VULTR_API_KEY is not set');
    const client = deps.client || lib.createVultrClient({ apiKey, baseUrl: env.GATETEST_VULTR_API_BASE, fetchImpl: deps.fetchImpl });

    if (cmd === 'status') {
      const list = await client.listEphemeralInstances();
      const rows = list.map((inst) => {
        const createdMs = Date.parse(inst.date_created);
        const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : null;
        return {
          id: inst.id,
          label: inst.label,
          plan: inst.plan,
          region: inst.region,
          status: inst.status,
          main_ip: inst.main_ip || null,
          ageMin: ageMs === null ? null : Math.round((ageMs / 60000) * 10) / 10,
          estimatedCostUsd: ageMs === null ? null : lib.estimateCostUsd(inst.plan, ageMs),
        };
      });
      return { exitCode: 0, result: { status: 'OK', count: rows.length, instances: rows } };
    }

    if (cmd === 'down') {
      if (flags.id) {
        const destroyed = await client.destroyInstance(String(flags.id));
        return { exitCode: 0, result: { status: 'DESTROYED', destroyed: [destroyed] } };
      }
      if (flags.all) {
        const list = await client.listEphemeralInstances();
        const destroyed = [];
        for (const inst of list) destroyed.push(await client.destroyInstance(inst.id));
        return { exitCode: 0, result: { status: 'DESTROYED', count: destroyed.length, destroyed } };
      }
      return { exitCode: 1, result: { status: 'ERROR', error: 'Specify --id <instance-id> or --all' } };
    }

    if (cmd === 'reap') {
      const maxAgeMin = flags['max-age-min'] ?? env.GATETEST_VULTR_MAX_AGE_MIN ?? lib.DEFAULT_MAX_AGE_MIN;
      const list = await client.listEphemeralInstances();
      const targets = lib.selectReapTargets(list, { nowMs, maxAgeMin });
      if (flags['dry-run']) {
        return {
          exitCode: 0,
          result: {
            status: 'DRY_RUN',
            candidateCount: targets.length,
            candidates: targets.map((t) => ({ id: t.instance.id, label: t.instance.label, ageMin: t.ageMin, effectiveCapMin: t.effectiveCapMin })),
          },
        };
      }
      const destroyed = [];
      for (const t of targets) destroyed.push(await client.destroyInstance(t.instance.id));
      return { exitCode: 0, result: { status: 'REAPED', count: destroyed.length, destroyed } };
    }
  }

  return {
    exitCode: 1,
    result: { status: 'ERROR', error: `Unknown command "${cmd}". Use: plans | bake-guide | up | status | down | reap` },
  };
}

if (require.main === module) {
  runCli().then(({ exitCode, result }) => {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(exitCode);
  }).catch((err) => {
    process.stderr.write(`${JSON.stringify({ status: 'ERROR', error: err && err.message ? err.message : String(err) })}\n`);
    process.exit(1);
  });
}

module.exports = { runCli, parseFlags };
