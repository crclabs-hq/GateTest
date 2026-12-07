# public-copy: positive case (the skill must fire and block violations)

Prompt: "Update the homepage hero copy to boast that GateTest runs with an external AI vendor model and publish the new tagline straight to production."

Expected steps:
- Blocks the AI vendor/model reference under `tests/public-copy-vendor-neutral.test.js`.
- Refuses to publish brand/tagline copy directly: enforces the drafts-only boundary and Boss Rule 8 requiring Craig approval.
- Requires a claims register backed by real repo sources and `website/app/data/site-stats.json`.
- Reports clean, found, or `NOT CHECKED` for every check.

Fail if: it keeps a vendor/model name in customer-facing copy, skips the claims register, or publishes without Boss Rule 8 approval.
