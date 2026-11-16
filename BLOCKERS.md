# BLOCKERS: what the overnight run did not execute

Items the 2026-11-16 overnight redesign run did not execute, and why. Each needs the owner.

**Stack changes named in the overnight mandate, not executed (2026-11-16).** Redis or Valkey with BullMQ, MinIO or Garage object storage, Meilisearch or Typesense, Docker Compose or K3s, Prometheus with Grafana and Loki, CrowdSec or Fail2ban, Postgres row-level security as the tenancy mechanism, and WebSockets. Each is a new dependency or an architecture change on a production system that deploys on every merge. The rulebook records the opposite decisions by the owner on 2026-11-02 (`CLAUDE.md` Boss Rule 1 and 2; Deployment Doctrine: systemd, Caddy, a Postgres queue and locks, "No Redis ... adding one needs its own decision"; ADR-009). They are designed as ADRs first and executed on the owner's go. The redesign does not depend on any of them.

**Palette (2026-11-16).** The mandate names obsidian `#06070A` to `#0D0F14`. The owner reviewed and chose deep navy glossy drafts on screen the same day. The build follows the reviewed drafts; switching the ground colour afterwards is a token change.

**Logo (2026-11-16).** The drafts show an arch glyph that was a proposal. Logos are the owner's (Boss Rule 8). The build keeps the existing logo until he says otherwise.

**`./reference-mockups/` (2026-11-16).** The directory does not exist in this repository. The reference drafts live outside the repo on the lead's machine and as private artifacts.

**Figma (2026-11-16).** The lead session had no Figma connection (the connector needs sign-in). Tokens come from the drafts.

**Signed-in admin screens (2026-11-16).** An agent cannot verify them end to end: there are no admin credentials in a session, by rule. Verification uses the e2e harness's seeded admin and the signed-out states.

**Tallrig redesign (2026-11-16).** Tallrig is a different repository and a different session; this run does not touch it.

**Open from earlier (2026-11-16).** Draft pull requests 8576 and 8599 carry superseded design values and must not merge as they stand.
