'use strict';
/**
 * GateTest standalone Vultr ephemeral runner library (GT-F.149 Option 1).
 *
 * 100% separate from Merjax: runs against GateTest's own Vultr sub-account so
 * pre-revenue CI and burst compute cost ~$0 when idle (snapshot ~$1/mo +
 * hourly billing only while running, auto-destroyed on down/reap).
 *
 * Fail-closed safety invariants:
 * - Every instance carries REQUIRED_TAG ('gatetest-ephemeral-ci').
 * - destroyInstance refuses any instance lacking REQUIRED_TAG (protects gatetest-1).
 * - Automatic backups are always 'disabled' (no 20% surcharge on throwaway VMs).
 * - Plans under 4 GB RAM are refused (Next.js build / Chromium OOM floor).
 * - Always calls DELETE /v2/instances/{id} (Destroy), never Halt/Stop.
 */

const REQUIRED_TAG = 'gatetest-ephemeral-ci';
const DEFAULT_BASE_URL = 'https://api.vultr.com/v2';
const DEFAULT_PLAN = 'vhp-4c-8gb-amd';
const DEFAULT_REGION = 'syd';
const DEFAULT_IDLE_MIN = 20;
const DEFAULT_MAX_AGE_MIN = 120;
const HARD_MAX_AGE_MIN = 360;
const DEFAULT_TIMEOUT_MS = 15000;

const APPROVED_PLANS = Object.freeze({
  'vc2-2c-4gb': Object.freeze({ vcpu: 2, ramGb: 4, storage: '80 GB SSD', hourlyUsd: 0.030, monthlyUsd: 20, tier: 'regular' }),
  'vhp-2c-4gb-amd': Object.freeze({ vcpu: 2, ramGb: 4, storage: '100 GB NVMe', hourlyUsd: 0.036, monthlyUsd: 24, tier: 'high-performance' }),
  'vc2-4c-8gb': Object.freeze({ vcpu: 4, ramGb: 8, storage: '160 GB SSD', hourlyUsd: 0.060, monthlyUsd: 40, tier: 'regular' }),
  'vhp-4c-8gb-amd': Object.freeze({ vcpu: 4, ramGb: 8, storage: '200 GB NVMe', hourlyUsd: 0.071, monthlyUsd: 48, tier: 'high-performance' }),
  'vhp-8c-16gb-amd': Object.freeze({ vcpu: 8, ramGb: 16, storage: '350 GB NVMe', hourlyUsd: 0.143, monthlyUsd: 96, tier: 'high-performance' }),
});

const SNAPSHOT_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const REGION_RE = /^[a-z]{3}$/;
const LABEL_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const INSTANCE_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;

function validatePlan(planId) {
  if (typeof planId !== 'string' || !Object.prototype.hasOwnProperty.call(APPROVED_PLANS, planId)) {
    const allowed = Object.keys(APPROVED_PLANS).join(', ');
    throw new Error(`Unsupported or under-provisioned Vultr plan "${planId}" (min 4 GB RAM required). Approved: ${allowed}`);
  }
  return APPROVED_PLANS[planId];
}

function validateIntRange(value, name, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max} (got ${value})`);
  }
  return n;
}

function buildCloudInitUserData({ idleMin, maxAgeMin }) {
  const idle = validateIntRange(idleMin, 'idleMin', 5, 120);
  const maxAge = validateIntRange(maxAgeMin, 'maxAgeMin', 15, HARD_MAX_AGE_MIN);
  // Zero secrets in cloud-init: clears any baked registration state and stamps TTL metadata.
  const script = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'rm -f /var/lib/gatetest-ci/state/registration.json',
    'install -d -m 0755 /etc/gatetest-ci',
    `printf 'EPHEMERAL_IDLE_MIN=${idle}\\nEPHEMERAL_MAX_AGE_MIN=${maxAge}\\n' > /etc/gatetest-ci/ephemeral.env`,
    '',
  ].join('\n');
  return Buffer.from(script, 'utf8').toString('base64');
}

function buildCreateInstancePayload(opts = {}) {
  const snapshotId = String(opts.snapshotId || '').trim();
  if (!SNAPSHOT_ID_RE.test(snapshotId)) {
    throw new Error('snapshotId is required and must be a valid Vultr snapshot UUID');
  }
  const plan = String(opts.plan || DEFAULT_PLAN).trim();
  const planSpec = validatePlan(plan);
  const region = String(opts.region || DEFAULT_REGION).trim().toLowerCase();
  if (!REGION_RE.test(region)) throw new Error(`Invalid Vultr region "${region}" (expected 3-letter code, e.g. syd)`);
  const idleMin = validateIntRange(opts.idleMin ?? DEFAULT_IDLE_MIN, 'idleMin', 5, 120);
  const maxAgeMin = validateIntRange(opts.maxAgeMin ?? DEFAULT_MAX_AGE_MIN, 'maxAgeMin', 15, HARD_MAX_AGE_MIN);
  const suffix = String(opts.labelSuffix || Date.now().toString(36)).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 12);
  const label = String(opts.label || `gatetest-ci-eph-${suffix}`).trim().toLowerCase();
  if (!LABEL_RE.test(label)) throw new Error(`Invalid instance label "${label}"`);

  const payload = {
    region,
    plan,
    snapshot_id: snapshotId,
    label,
    hostname: label,
    backups: 'disabled',
    enable_ipv6: false,
    ddos_protection: false,
    tags: [REQUIRED_TAG, 'gatetest-ci', `idle-min:${idleMin}`, `max-age-min:${maxAgeMin}`],
    user_data: buildCloudInitUserData({ idleMin, maxAgeMin }),
  };

  if (Array.isArray(opts.sshKeyIds) && opts.sshKeyIds.length > 0) {
    const keys = opts.sshKeyIds.map((k) => String(k).trim()).filter(Boolean);
    for (const k of keys) {
      if (!SNAPSHOT_ID_RE.test(k)) throw new Error(`Invalid SSH key ID "${k}"`);
    }
    payload.sshkey_id = keys;
  }

  return { payload, planSpec };
}

function hasRequiredTag(instance) {
  return Boolean(instance && Array.isArray(instance.tags) && instance.tags.includes(REQUIRED_TAG));
}

function assertDestroyAllowed(instance) {
  if (!instance || typeof instance !== 'object' || !instance.id) {
    throw new Error('Refused destroy: missing instance metadata');
  }
  if (!hasRequiredTag(instance)) {
    throw new Error(`Refused destroy: instance "${instance.id}" (${instance.label || 'unknown'}) lacks required tag "${REQUIRED_TAG}"`);
  }
  return true;
}

function parseTagMaxAgeMin(instance) {
  if (!instance || !Array.isArray(instance.tags)) return null;
  for (const tag of instance.tags) {
    if (typeof tag === 'string' && tag.startsWith('max-age-min:')) {
      const n = Number(tag.slice('max-age-min:'.length));
      if (Number.isInteger(n) && n >= 15 && n <= HARD_MAX_AGE_MIN) return n;
    }
  }
  return null;
}

function selectReapTargets(instances, { nowMs = Date.now(), maxAgeMin = DEFAULT_MAX_AGE_MIN } = {}) {
  const capMin = validateIntRange(maxAgeMin, 'maxAgeMin', 1, HARD_MAX_AGE_MIN);
  const targets = [];
  for (const inst of Array.isArray(instances) ? instances : []) {
    if (!hasRequiredTag(inst)) continue;
    const createdMs = Date.parse(inst.date_created);
    if (!Number.isFinite(createdMs)) continue;
    const tagCap = parseTagMaxAgeMin(inst);
    const effectiveCapMin = tagCap !== null ? Math.min(capMin, tagCap) : capMin;
    const ageMin = (nowMs - createdMs) / 60000;
    if (ageMin >= effectiveCapMin) {
      targets.push({ instance: inst, ageMin: Math.round(ageMin * 10) / 10, effectiveCapMin });
    }
  }
  return targets;
}

function estimateCostUsd(planId, ageMs) {
  const spec = APPROVED_PLANS[planId];
  if (!spec || !Number.isFinite(ageMs) || ageMs < 0) return null;
  const billedHours = Math.max(1, Math.ceil(ageMs / 3600000));
  return Math.round(billedHours * spec.hourlyUsd * 1000) / 1000;
}

function createVultrClient({ apiKey, baseUrl = DEFAULT_BASE_URL, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('GATETEST_VULTR_API_KEY is required');
  }
  const cleanKey = apiKey.trim();
  const root = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');

  async function request(method, reqPath, body) {
    const headers = { Authorization: `Bearer ${cleanKey}`, Accept: 'application/json' };
    const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetchImpl(`${root}${reqPath}`, init);
    const text = res.status === 204 ? '' : await res.text();
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }
    }
    if (!res.ok) {
      const detail = (json && (json.error || json.message)) ? String(json.error || json.message) : `HTTP ${res.status}`;
      throw new Error(`Vultr API ${method} ${reqPath} failed (${res.status}): ${detail}`);
    }
    return json;
  }

  return {
    async listEphemeralInstances() {
      const data = await request('GET', `/instances?tag=${encodeURIComponent(REQUIRED_TAG)}&per_page=100`);
      const all = Array.isArray(data && data.instances) ? data.instances : [];
      return all.filter(hasRequiredTag);
    },
    async getInstance(id) {
      if (!INSTANCE_ID_RE.test(String(id || ''))) throw new Error(`Invalid instance ID "${id}"`);
      const data = await request('GET', `/instances/${encodeURIComponent(id)}`);
      return data && data.instance ? data.instance : null;
    },
    async createInstance(payload) {
      const data = await request('POST', '/instances', payload);
      return data && data.instance ? data.instance : null;
    },
    async destroyInstance(id) {
      const inst = await this.getInstance(id);
      assertDestroyAllowed(inst);
      await request('DELETE', `/instances/${encodeURIComponent(inst.id)}`);
      return { destroyed: true, id: inst.id, label: inst.label || null };
    },
  };
}

module.exports = {
  REQUIRED_TAG,
  DEFAULT_BASE_URL,
  DEFAULT_PLAN,
  DEFAULT_REGION,
  DEFAULT_IDLE_MIN,
  DEFAULT_MAX_AGE_MIN,
  HARD_MAX_AGE_MIN,
  APPROVED_PLANS,
  validatePlan,
  buildCloudInitUserData,
  buildCreateInstancePayload,
  hasRequiredTag,
  assertDestroyAllowed,
  selectReapTargets,
  estimateCostUsd,
  createVultrClient,
};
