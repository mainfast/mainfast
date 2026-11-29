# Mainfast on GitLab

The five checks run as jobs in your own GitLab pipelines, on your own runner minutes.
Free, no key, no account. How each check maps to GitLab: [platforms.md](platforms.md).

## Set up

From the repository root:

```bash
npx mainfast init --platform gitlab
```

It writes `.gitlab-ci.yml` (or, when you already have one, prints the lines to add) and a starter
`.mainfast.yml`. It never edits an existing pipeline file, never commits or pushes, and never
changes project settings. The checks are CI/CD components from the
[GitLab CI/CD Catalog](https://gitlab.com/explore/catalog/mainfast-ci/mainfast), pinned to the
release, as in [`gitlab/example.gitlab-ci.yml`](../gitlab/example.gitlab-ci.yml):

```yaml
include:
  - component: $CI_SERVER_FQDN/mainfast-ci/mainfast/intact@0.4.1
    inputs:
      fail_on: error           # report-only (off) unless you set this
  - component: $CI_SERVER_FQDN/mainfast-ci/mainfast/migrations@0.4.1
```

`@~latest` follows every release instead; a pinned version changes only when you change it.

**Without the Catalog** (a self-managed GitLab, which cannot include components from gitlab.com):
include the same files from the release tag on GitHub, each pinned by its hash (`integrity:`,
GitLab 17.9+), as in [`gitlab/example-remote.gitlab-ci.yml`](../gitlab/example-remote.gitlab-ci.yml).
`init --include remote` writes these, and is the default when the origin remote is not gitlab.com:

```yaml
include:
  - remote: https://raw.githubusercontent.com/mainfast/mainfast/v0.4.1/gitlab/templates/intact.yml
    integrity: sha256-…        # from gitlab/example-remote.gitlab-ci.yml or init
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

## The tokens

Merge request pipelines run the branch's own code, so the token they see gets the least that works,
and Rollcall's token is a separate, protected one.

- `MAINFAST_GITLAB_TOKEN` (Settings > CI/CD > Variables, **masked**, not protected so merge request
  pipelines get it): a project access token with the `api` scope and the **Developer** role
  (Settings > Access tokens), scoped to this project. GitLab has no narrower scope that can post a
  commit status or a note. On the Free tier, where project access tokens may not be available, a
  group or personal access token works the same way, but reaches more than this project; prefer a
  project token.
- `MAINFAST_GITLAB_ROLLCALL_TOKEN` (**protected and masked**): only pipelines on protected refs see
  it, such as a schedule on the default branch, so no merge request pipeline can read it. A project
  access token with `read_api`, or `api` with the **Reporter** role for the tracking issue. Rollcall
  refuses to run in a merge request pipeline.

On a self-managed GitLab the jobs talk to the server they run on (`CI_API_V4_URL`). Locally,
`audit` sends a token to gitlab.com only, or to the server named by `MAINFAST_GITLAB_URL`
(`https://host[:port]`) when it is the origin remote's own host; a remote is never trusted on its
name.

With it, each check posts:

- a commit status `mainfast/<check>` in the pipeline (a failed one fails the pipeline),
- one note on the merge request, updated in place on every run and marked resolved when the
  findings are gone. Only notes written by the token's own user are ever edited.

Without it, the jobs still run, fail on findings and write their Code Quality report, but post
nothing. Migrations needs it to re-check open MRs, Owners to check each owner, Evidence to read the
MR's description and its jobs.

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
npx mainfast audit rollcall --platform gitlab    # needs MAINFAST_GITLAB_TOKEN in your shell
```
