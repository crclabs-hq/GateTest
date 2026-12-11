# Sovereign Verification Appliance (`infra/appliance/`)

| File | Role |
|---|---|
| `Dockerfile` | Hardened air-gap image (`--network=none` compatible, UID 10001, no telemetry) |
| `docker-compose.sovereign.yml` | Single-tenant stack on an `internal: true` network |
| `gatetest-appliance.service` | The systemd unit |
| `install.sh` | Copies the compose file and the unit into the install directory |

## Where the systemd unit lives

The unit is `infra/appliance/gatetest-appliance.service`, flat beside the
compose file. There is deliberately **no** `infra/appliance/systemd/`
directory: `install.sh`, `scripts/build-airgap-bundle.mjs`,
`scripts/verify-m3-surfaces.mjs` and three sovereign tests read the unit at
this path and the bundle layout (`appliance/gatetest-appliance.service`)
is part of the air-gap bundle contract. The older mention of
`infra/appliance/systemd/**` in `docs/MASTER_BUILD_PLAN.md` is superseded by
this file. `tests/appliance-systemd-location.test.js` pins the decision.

Offline boot-and-scan proof: `docs/proofs/gt-s33-appliance-offline.md`.
