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
changes project settings. What it includes depends on where the project lives:

- **On gitlab.com** (the origin remote is `gitlab.com`): the CI/CD components from the
  [GitLab CI/CD Catalog](https://gitlab.com/explore/catalog/mainfast-ci/mainfast), each pinned to the
  commit of a release tag, as in [`gitlab/example.gitlab-ci.yml`](../gitlab/example.gitlab-ci.yml):

  ```yaml
  include:
    - component: gitlab.com/mainfast-ci/mainfast/intact@<commit> # 0.4.1
      inputs:
        fail_on: error         # report-only (off) unless you set this
  ```

  The commit is the one in [`cli/src/pins.json`](../cli/src/pins.json) (`gitlab.commit`) and the
  [pinned releases](../README.md#pinned-releases) table. To check it yourself:
  `git ls-remote https://gitlab.com/mainfast-ci/mainfast.git refs/tags/0.4.1` prints the same SHA.
  A commit cannot move; a tag (`@0.4.1`, `@~latest`) can, so init never writes one.
- **Anywhere else** (self-managed GitLab, or no origin remote): the same files from the release tag
  on GitHub, each pinned by its hash (`integrity:`, GitLab 17.9+), as in
  [`gitlab/example-remote.gitlab-ci.yml`](../gitlab/example-remote.gitlab-ci.yml). GitLab refuses a
  file whose hash differs. `--include remote` writes these on gitlab.com too.

  ```yaml
  include:
    - remote: https://raw.githubusercontent.com/mainfast/mainfast/v0.4.1/gitlab/templates/intact.yml
      integrity: sha256-…      # from gitlab/example-remote.gitlab-ci.yml or init
  ```

Always write the component's host as `gitlab.com`, never `$CI_SERVER_FQDN`: on a self-managed GitLab
the variable resolves to a `mainfast-ci/mainfast` project on that server, which anyone may create.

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

A merge request pipeline runs the source branch's own `.gitlab-ci.yml`, so any variable it can see
can be read by anyone who can push a branch: one `echo $MAINFAST_GITLAB_TOKEN | base64` gets past
masking. A token with the Developer role could then approve merge requests where the bot is an
eligible approver, post a fake passing `mainfast/<check>` status, or push to unprotected branches.
So the token that can do that is **protected**, and merge request pipelines run without it.

- `MAINFAST_GITLAB_TOKEN` (Settings > CI/CD > Variables, **protected and masked**): a project
  access token with the `api` scope (Settings > Access tokens), scoped to this project. Name it
  `Mainfast`: its notes then show as Mainfast, with GitLab's bot badge.
  - Role: **Developer** is the least that can post a commit status, which the Migrations re-check
    needs (a push to the default branch posts `mainfast/migrations` into every stale MR's
    pipeline). Reading merge requests, members and jobs and writing notes need only **Reporter**:
    if you do not use the Migrations re-check, give it Reporter.
  - Keep it out of approvals: on Premium, require approvals through approval rules with named
    users or groups that do not include the token's bot user, rather than "All eligible users".
    (On Free, approvals do not gate a merge.)
  - On the Free tier, where project access tokens may not be available, a group or personal access
    token works the same way, but reaches more than this project; prefer a project token.
- `MAINFAST_GITLAB_ROLLCALL_TOKEN` (**protected and masked**): Rollcall's own, used by its
  scheduled pipeline only. A project access token with `read_api`, or `api` with the **Reporter**
  role for the tracking issue. Name it `Mainfast` too, so the tracking issue is created by
  Mainfast. Rollcall refuses to run in a merge request pipeline.

Only pipelines on protected branches and tags see a protected variable: pushes to the default
branch (Intact, the Migrations re-check), and schedules on it (Rollcall, the full Owners audit). A
merge request pipeline from an unprotected source branch does not, and its jobs run in the
**no-token mode**: each job still runs, fails on findings (which fails the pipeline and, with
"Pipelines must succeed", blocks the merge) and writes its Code Quality report into the merge
request widget. It posts no `mainfast/<check>` status and no note, Owners cannot check that each
owner is a member, and Evidence reads git alone (not the MR's description or its jobs).

If you want the notes on merge requests, the other choice is an **unprotected** token, which every
developer can read. Then give it the **Reporter** role: it can read and write notes, but cannot
push, merge or post commit statuses, and it can approve only if an approval rule names it or its
group, so do not. Its status posts fail (the jobs say so and carry on), and the Migrations re-check
then cannot mark stale MRs; a protected Developer token cannot be used alongside it under the same
name. Never make a Developer token unprotected.

**Forks.** By default a merge request from a fork runs in the fork's project, with the fork's
variables, so it gets no Mainfast token. "Run pipelines in the parent project for merge requests
from forked projects" (Settings > CI/CD) runs the fork's code with the parent's unprotected
variables: with it on, an unprotected token is readable by anyone who can open a fork. Review the
fork's changes before you run such a pipeline, and keep every Mainfast token protected.

On a self-managed GitLab the jobs talk to the server they run on (`CI_API_V4_URL`). Locally,
`audit` sends a token to gitlab.com only, or to the server named by `MAINFAST_GITLAB_URL`
(`https://host[:port]`) when it is the origin remote's own host; a remote is never trusted on its
name.

With a token, each check posts:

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

**This does not prove Mainfast ran.** The merge request pipeline is built from the source branch's
own `.gitlab-ci.yml`, so a merge request that deletes the Mainfast `include:` (or overrides a job's
`rules:` to `when: never`) still has a passing pipeline, and "Pipelines must succeed" lets it
merge. Nothing in GitLab requires a `mainfast/<check>` status to exist. To close that:

- **Run Mainfast from outside the branch** (Ultimate): a
  [pipeline execution policy](https://docs.gitlab.com/user/application_security/policies/pipeline_execution_policies/)
  in a security policy project that injects the Mainfast components into every pipeline of the
  project, which the branch's `.gitlab-ci.yml` cannot remove.
- **Or require the result** (Ultimate):
  [external status checks](https://docs.gitlab.com/user/project/merge_requests/status_checks/)
  with "Status checks must succeed" on make a merge wait for a named check that an outside
  service answers through the API, which the branch cannot satisfy by editing its pipeline file.
  Mainfast does not answer external status checks yet (the hosted App for GitLab is coming soon),
  so today a policy-injected job is the route.
- **Review pipeline changes** (Premium): put `.gitlab-ci.yml` (and any local files it includes)
  in CODEOWNERS with owners who would notice Mainfast going missing, and turn on "Code owner
  approval" on the protected default branch.
- **Audit it**: Rollcall reports merged merge requests whose head commit has no Mainfast result
  at all (`merged-without-mainfast`), while older and newer merges have one.

Code owner approval itself (Owners checks the file; GitLab enforces it) needs GitLab Premium and a
protected default branch with "Code owner approval" on.

The Migrations re-check posts `mainfast/migrations` with `ref: refs/merge-requests/<iid>/head`;
GitLab attaches it to the latest pipeline for that ref. Check once that a stale MR shows the
failed status in its own pipeline (it did on gitlab.com in our test project). If your project
uses merged results pipelines and the status lands elsewhere, the stale MR is still flagged by
its note and on its next pipeline.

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
