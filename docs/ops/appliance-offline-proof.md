# Sovereign Air-Gapped Appliance — Offline (`--network=none`) Proof

This document records the reproducible offline boot, zero-egress, and scan verification for the GateTest Sovereign Appliance (`GT-S.33`), verified by [`scripts/ops/verify-appliance-offline-proof.js`](../../scripts/ops/verify-appliance-offline-proof.js).

## What Is Verified

1. **Manifest Hardening Audit (`infra/appliance/`)**
   - Audits `infra/appliance/docker-compose.sovereign.yml` and `infra/appliance/gatetest-appliance.service` via `auditApplianceManifests()` (`src/core/sovereign-appliance.js`): `internal: true` air-gapped network, `read_only: true` rootfs, `cap_drop: [ALL]`, `no-new-privileges:true`, non-root UID `1001:1001`, `GATETEST_AIRGAP=1`, `GATETEST_NO_TELEMETRY=1`, `GATETEST_ENFORCE_STANDING=1`, and zero hardcoded secrets.
2. **Local Node Zero-Egress Preload Control Pair (`--skip-docker` safe in CI)**
   - Enforces `enforceAirgapPolicy()` and injects a `--require` preload trapping `net.Socket.prototype.connect`, `tls.connect`, `http.request`, `https.request`, `dns.lookup`, `dns.resolve*`, and `globalThis.fetch`.
   - **Negative control (trap check):** proves attempted outbound `fetch`, TCP `net.connect`, and `dns.lookup` fail closed with `ERR_AIRGAP_EGRESS_BLOCKED` (`3/3` blocked).
   - **Positive offline scan:** runs `bin/gatetest.js --suite quick --offline --format json` on a planted defect fixture (`ssrf`, `sqlMigrations`, `asyncIteration`, `unparseable.js`) with `0` outbound egress attempts.
   - **Clean negative-control scan:** scans real third-party code (`minimatch`) offline with `0` false blocking errors and explicit `notChecked` disclosures.
3. **Real Container `--network=none` Hardened Boot & Scan Proof**
   - Launches `node:22-slim` with `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges:true --user 1001:1001 --tmpfs /tmp:rw,nosuid,nodev,size=256m` (no image pull; if Docker or a local Node 22 image is unavailable, or `--skip-docker` is passed, the verifier always reports honest top-level `NOT CHECKED` with exit `2` — never `PASSED`).
   - Proves kernel network-namespace isolation (`ifaces: ["lo"]`, TCP `1.1.1.1:443` -> `ENETUNREACH`, DNS `example.com` -> `EAI_AGAIN`), immutable root filesystem (`EROFS`), non-root UID (`1001`), real blocking findings on planted defects, and `0` false blocks on clean third-party code (`minimatch`).

## Command

```bash
node scripts/ops/verify-appliance-offline-proof.js --require-docker --json
```

## Recorded Raw Transcript (2026-12-14)

- **Manifest Audit:** `PASSED` (`0` findings)
- **Local Air-Gap Proof:** `PASSED` (`0` egress attempts, `3/3` trap probes blocked)
- **Container `--network=none` Proof:** `PASSED` (Docker Engine `29.5.2`, image `node:22-slim`, `uid: 1001`, `ifaces: ["lo"]`, `rootfsWrite: "EROFS"`, `tcp: "ENETUNREACH"`, `dns: "EAI_AGAIN"`)

```json
{
  "schemaVersion": 1,
  "verifiedAt": "2026-12-14T07:22:48.847Z",
  "verdict": "PASSED",
  "exitCode": 0,
  "manifestAudit": {
    "status": "PASSED",
    "ok": true,
    "findings": []
  },
  "localAirgap": {
    "status": "PASSED",
    "ok": true,
    "egressTrapControl": {
      "verified": true,
      "probes": {
        "fetch": "ERR_AIRGAP_EGRESS_BLOCKED",
        "tcp": "ERR_AIRGAP_EGRESS_BLOCKED",
        "dns": "ERR_AIRGAP_EGRESS_BLOCKED"
      },
      "blockedCount": 3
    },
    "egressAttemptsDuringScans": 0,
    "positiveDefectScan": {
      "exitCode": 1,
      "gateStatus": "BLOCKED",
      "counts": {
        "errors": 2,
        "warnings": 6,
        "notes": 2,
        "blocking": 2,
        "fixable": 1,
        "overridden": 0,
        "total": 10,
        "duplicatesCollapsed": 0
      },
      "notChecked": [
        "lint"
      ],
      "sampleIssues": [
        {
          "module": "ssrf",
          "ruleId": "ssrf:tainted-url",
          "severity": "error",
          "file": "src/planted-defects.js"
        },
        {
          "module": "sqlMigrations",
          "ruleId": "sql:drop-table",
          "severity": "error",
          "file": "migrations/001_drop.sql"
        },
        {
          "module": "secrets",
          "ruleId": "secrets:gitignore-exists",
          "severity": "warning",
          "file": null
        },
        {
          "module": "asyncIteration",
          "ruleId": "async-iteration:async-foreach",
          "severity": "warning",
          "file": "src/planted-defects.js"
        },
        {
          "module": "deadCode",
          "ruleId": "dead-code:unused-export",
          "severity": "warning",
          "file": "src/planted-defects.js"
        },
        {
          "module": "deadCode",
          "ruleId": "dead-code:unused-export",
          "severity": "warning",
          "file": "src/planted-defects.js"
        }
      ]
    },
    "cleanNegativeControl": {
      "target": "third-party:minimatch",
      "exitCode": 0,
      "gateStatus": "PASSED",
      "counts": {
        "errors": 0,
        "warnings": 3,
        "notes": 1,
        "blocking": 0,
        "fixable": 0,
        "overridden": 0,
        "total": 4,
        "duplicatesCollapsed": 0
      },
      "notChecked": [
        "lint",
        "deadCode"
      ]
    }
  },
  "dockerNetworkNone": {
    "status": "PASSED",
    "ok": true,
    "serverVersion": "29.5.2",
    "image": "node:22-slim",
    "hardeningFlags": [
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--user 1001:1001"
    ],
    "kernelIsolation": {
      "verified": true,
      "probe": {
        "uid": 1001,
        "ifaces": [
          "lo"
        ],
        "rootfsWrite": "EROFS",
        "tcp": "ENETUNREACH",
        "dns": "EAI_AGAIN"
      }
    },
    "positiveDefectScan": {
      "exitCode": 1,
      "gateStatus": "BLOCKED",
      "counts": {
        "errors": 2,
        "warnings": 6,
        "notes": 2,
        "blocking": 2,
        "fixable": 1,
        "overridden": 0,
        "total": 10,
        "duplicatesCollapsed": 0
      },
      "notChecked": [
        "lint"
      ],
      "sampleIssues": [
        {
          "module": "ssrf",
          "ruleId": "ssrf:tainted-url",
          "severity": "error",
          "file": "src/planted-defects.js"
        },
        {
          "module": "sqlMigrations",
          "ruleId": "sql:drop-table",
          "severity": "error",
          "file": "migrations/001_drop.sql"
        },
        {
          "module": "secrets",
          "ruleId": "secrets:gitignore-exists",
          "severity": "warning",
          "file": null
        },
        {
          "module": "asyncIteration",
          "ruleId": "async-iteration:async-foreach",
          "severity": "warning",
          "file": "src/planted-defects.js"
        },
        {
          "module": "deadCode",
          "ruleId": "dead-code:unused-export",
          "severity": "warning",
          "file": "src/planted-defects.js"
        },
        {
          "module": "deadCode",
          "ruleId": "dead-code:unused-export",
          "severity": "warning",
          "file": "src/planted-defects.js"
        }
      ]
    },
    "cleanNegativeControl": {
      "target": "third-party:minimatch",
      "exitCode": 0,
      "gateStatus": "PASSED",
      "counts": {
        "errors": 0,
        "warnings": 3,
        "notes": 1,
        "blocking": 0,
        "fixable": 0,
        "overridden": 0,
        "total": 4,
        "duplicatesCollapsed": 0
      },
      "notChecked": [
        "lint",
        "deadCode"
      ]
    }
  }
}
```
