# Mainfast on GitLab

The five checks run as GitLab CI/CD components in your own pipelines, on your own runner minutes.
Free, no key, no account. How each check maps to GitLab: [platforms.md](platforms.md).

## Set up

From the repository root:

```bash
npx mainfast init --platform gitlab
```

It writes `.gitlab-ci.yml` with the components (or, when you already have one, prints the lines
to add) and a starter `.mainfast.yml`. It never edits an existing pipeline file, never commits or
pushes, and never changes project settings. `--include remote` uses the same files from GitHub
instead of the CI/CD Catalog. By hand:

```yaml
include:
  - component: gitlab.com/mainfast-ci/mainfast/intact@0.4.0
    inputs:
      fail_on: error          # report-only (off) unless you set this
  - component: gitlab.com/mainfast-ci/mainfast/migrations@0.4.0
  - component: gitlab.com/mainfast-ci/mainfast/owners@0.4.0
  - component: gitlab.com/mainfast-ci/mainfast/evidence@0.4.0
  - component: gitlab.com/mainfast-ci/mainfast/rollcall@0.4.0
```

Without the CI/CD Catalog (a self-managed server, for example), include the same files from the
release tag on GitHub:

```yaml
include:
  - remote: https://raw.githubusercontent.com/mainfast/mainfast/v0.4.0/gitlab/templates/intact.yml
```

Each job runs `npx mainfast@<version> ci <check>` in `node:22` pinned by digest. Inputs: `stage`,
`version`, `image`, and `fail_on` where it applies. The source of each file is
[`gitlab/templates/`](../gitlab/templates/).

| Job | Runs on | Stage |
| --- | --- | --- |
| `mainfast-intact` | merge requests, pushes to the default branch | `test` |
| `mainfast-migrations` | merge requests; a push to the default branch re-checks every open MR | `test` |
| `mainfast-owners` | merge requests; schedules audit the whole CODEOWNERS | `test` |
| `mainfast-evidence` | merge requests, after your jobs | `.post` |
| `mainfast-rollcall` | schedules, "Run pipeline" | `test` |

The jobs have merge request rules. If your project also runs branch pipelines, add GitLab's
standard `workflow: rules` so a branch with an open MR does not run twice:

```yaml
workflow:
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH && $CI_OPEN_MERGE_REQUESTS
      when: never
    - if: $CI_COMMIT_BRANCH
    - if: $CI_PIPELINE_SOURCE == "schedule"
```

## The token

Add a CI/CD variable `MAINFAST_GITLAB_TOKEN` (Settings > CI/CD > Variables, masked, not
protected so merge request pipelines get it): a project access token with the `api` scope and the
Developer role (Settings > Access tokens). On the Free tier, where project access tokens may not be
available, a group or personal access token with `api` works the same way; notes are then written
as that user.

With it, each check posts:

- a commit status `mainfast/<check>` in the pipeline (a failed one fails the pipeline),
- one note on the merge request, updated in place on every run and marked resolved when the
  findings are gone. Only notes written by the token's own user are ever edited.

Without it, the jobs still run, fail on findings and write their Code Quality report, but post
nothing. Migrations needs it to re-check open MRs, Owners to check each owner, Evidence to read the
MR's description and its jobs, Rollcall to read anything at all.

## Blocking merges

Settings > Merge requests > Merge checks:

- **Pipelines must succeed**: on. A failed Mainfast job, or a failed `mainfast/<check>` status
  (Migrations posts one into an open MR's pipeline when main moves), then blocks the merge.
- **Skipped pipelines are considered successful**: off.

Code owner approval itself (Owners checks the file; GitLab enforces it) needs GitLab Premium and a
protected default branch with "Code owner approval" on.

## Schedules

Rollcall and the full Owners audit run on a pipeline schedule: Build > Pipeline schedules > New
schedule, weekly, on the default branch. Rollcall keeps one issue open while it finds problems and
closes it when they are gone.

## Locally

```bash
npx mainfast doctor --platform gitlab
npx mainfast audit owners --platform gitlab      # CODEOWNERS with GitLab's rules
npx mainfast audit rollcall --platform gitlab    # needs MAINFAST_GITLAB_TOKEN
```
