# ADR-007: GateTest owns its secrets; Tallrig and Gluecron hold none

**Status:** ACCEPTED, 2026-10-31. Supersedes ADR-002 (`docs/plans/ADR-002-secrets-vault.md`).

**Decision (Craig, 2026-10-31, mandatory):**
> "these platforms need to be kept separate mandatory end of story. All i ask was to copy the infra secrets panel and how it works."

1. GateTest's runtime secrets live in GateTest's own encrypted vault (`platform_secrets`, `website/app/lib/secrets/`), edited at `/admin/secrets`, rendered to `/var/lib/gatetest/unit-env/platform.env`. That file is the web unit's last `EnvironmentFile=`.
2. GateTest holds no runtime dependency on Tallrig for secrets: no pull, no key, no link into Tallrig's admin, no "edit in Tallrig" copy. Tallrig and Gluecron never hold GateTest's secrets.
3. Copying Tallrig's secrets panel (the layout, step-up, reveal, audit) is welcome; depending on it is not. Vault parity work is separate from this decision.

**What ADR-002 got wrong.** It made Tallrig the source of truth and the box a puller. That coupled GateTest's boot to another platform's availability, its key and its tenant model, and put GateTest's credentials in a third party's store. The measurements in ADR-002 stay true as dated records; the direction is withdrawn.

**What this retires** (all removed in the PR that adds this file): `scripts/deploy/tallrig-env-pull.js`, `tallrig-env-pull-dryrun.js`, `install-env-pull.sh`, the `gatetest-env-pull.{service,timer,path}` units, the panel's source card and "Pull now" / "Apply removals" route, the pull reason codes, and the box-only names `TALLRIG_ENV_PULL_KEY`, `GATETEST_TALLRIG_TENANT`, `GATETEST_TALLRIG_EXTRA_NAMES`.

**What it does not touch.** The Tallrig mail/AI platform API (`TALLRIG_BASE_URL`, `TALLRIG_API_KEY`, `mail-transport.js`) is a service integration, not secrets storage. Whether it too should be separated is Craig's question.

## Zero-loss migration

A box may today get secrets from `/var/lib/gatetest/unit-env/tallrig.env`. Nothing stops reading that file until the vault holds its values.

`scripts/deploy/import-tallrig-env.js`, called once by `deploy-on-box.sh` (after `npm install`, before the build), guarded by the marker `/var/lib/gatetest/unit-env/.tallrig-env-imported`:

| State | Meaning | Effect |
|---|---|---|
| `imported` | every name is in the vault, `platform.env` holds every live value, the marker is written | `tallrig.env` is renamed to `tallrig.env.migrated`; the retired pull units are disabled and deleted |
| `done` | the marker exists | a stray `tallrig.env` is renamed aside; nothing else |
| `nothing_to_import` | no `tallrig.env` on this box | nothing |
| `not_checked` | store not ready, database unreachable, a name refused, a write or audit failed | **no marker, `tallrig.env` stays and keeps loading**, the deploy continues, a warning is printed, the next deploy retries |

Rules: the live value of a name is `platform.env`'s when present, else `tallrig.env`'s (the old load order), so migration changes no running value. A name already in the vault is never overwritten. Every vault write is audited with actor `migration:tallrig-env`. Names and counts are printed, never values. `tests/import-tallrig-env.test.js` proves an unmigrated or failed-import box keeps its secrets.

The web unit keeps one optional `EnvironmentFile=-.../tallrig.env` line as a migration shim (systemd cannot make it conditional). It is removed in a later commit once every box shows the marker.

## Hand steps for Craig (no values; listed in `docs/ops/blocking-on-craig.json`)

a. Revoke the GateTest-tenant platform key in Tallrig.
b. After the deploy's import line reads `state=imported`, delete GateTest's secrets from Tallrig's tenant panel.
c. Remove `TALLRIG_ENV_PULL_KEY` from the box env file.
d. Delete `tallrig.env.migrated` from the unit-env directory once the site has run a day on the vault.

## Alternatives rejected

- Keep the pull as an optional import path: still a runtime dependency and a credential for another platform on the box.
- Delete `tallrig.env` without importing: loses any secret the vault lacks. Refused on Doctrine 1.
