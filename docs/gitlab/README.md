# GateTest on GitLab: CI/CD Catalog component (GT-D.12)

One include line puts GateTest findings in the merge request widget.

```yaml
include:
  - component: $CI_SERVER_FQDN/<group>/gatetest-component/gatetest@<version>
```

Inputs (all optional): `stage` (default `test`), `suite` (default `quick`), `cli_version` (pinned, never `latest`), `image`, `post_note` (default `true`).

## What it does

The job runs `npx -p @gatetest/cli@<pinned> gatetest --suite <suite> --diff --gitlab` on merge request pipelines and declares two reports under `artifacts: reports:`:

| Report | File | Shows up as |
|---|---|---|
| Code Quality (Code Climate subset) | `.gatetest/reports/gl-code-quality-report.json` | the Code Quality widget on the MR |
| SAST (schema 15.1.4) | `.gatetest/reports/gl-sast-report.json` | the security widget; security-class modules only (`MODULE_SECURITY_META` in `src/reporters/sarif-reporter.js`, the table that gives GitHub its security-severity) |

GitLab's own Code Quality CI template is deprecated in 17.3 and removed in 19.0, which is why this writes the report itself.

The gate job has no `allow_failure`: a blocked gate fails the job. The merge request note runs in `after_script` and cannot change the job result.

Finding identity is the baseline fingerprint (`src/core/baseline.js`: module, rule name without line numbers, file), numbered per repeat, so a finding that moves lines keeps its fingerprint. Info-level, suppressed and `.gatetestignore`d findings are left out, as in SARIF.

## The merge request note

`gatetest gitlab-mr-note` posts or updates ONE note using the same body renderer as the PR comment. `CI_JOB_TOKEN` cannot create merge request notes, so it needs the CI/CD variable `GATETEST_GITLAB_TOKEN` (a project access token with `api` scope, masked). Without it the step prints `gitlab-mr-note: not posted: <reason>` and exits 0; every failure path does the same.

## Not run on GitLab

Built and tested without a GitLab instance. Verified here: the reporters (unit tests, and a real CLI run that wrote both files), the note's HTTP calls against a fake client, and the component file parsing with `spec: inputs`. NOT verified: that GitLab accepts the component, renders the widgets, or that its schema validators accept the SAST file; the exact `CI_*` variable behaviour of a live runner.

## Needs Craig (Boss Rule 4/7: a new external surface)

1. Create a GitLab project (e.g. `gatetest-component`) and mark it a CI/CD Catalog project.
2. Copy `templates/gatetest.yml` into it at `templates/gatetest.yml` plus a README, tag a release (`1.0.0`) and publish to the Catalog.
3. The component's default `cli_version` is the package version; `--gitlab` and `gitlab-mr-note` ship in the first npm release after this change. Publish the component only after that release, or the pinned CLI rejects the flag.
4. Run it once on a real merge request and confirm both widgets and the note.
