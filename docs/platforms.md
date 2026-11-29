# Platforms: GitHub, GitLab and Bitbucket

Mainfast runs the same five checks on GitHub, GitLab and Bitbucket Cloud. On GitLab it was tested
on gitlab.com; a self-managed server is read from the job's own CI variables (`CI_API_V4_URL`) and
includes the files from GitHub with `include: remote:` (the Catalog components are on gitlab.com),
but has not been tested. The engines read git and do not depend on a host. Each host has its own way to ship the
checks, to read merge request or pull request data and to show the result, and a thin adapter in
[`packages/shared/src/hosts.ts`](../packages/shared/src/hosts.ts) handles those three things.

| | GitHub | GitLab | Bitbucket Cloud |
| --- | --- | --- | --- |
| Ships as | five Actions (`mainfast/<check>`), or the hosted App (Enterprise) | on gitlab.com, CI/CD components from the GitLab CI/CD Catalog (`gitlab.com/mainfast-ci/mainfast/<check>@<commit>`); elsewhere the same files from the release tag (`include: remote:` + `integrity:`) | steps in `bitbucket-pipelines.yml` (written by `mainfast init --platform bitbucket`) |
| Runs | `node24` Action | `npx mainfast@<version> ci <check>` in `node:22` (pinned by digest) | the same command, in the same image |
| Result on the change | check run (status for Migrations) + sticky PR comment | commit status `mainfast/<check>` in the pipeline + one sticky MR note + Code Quality report | build status `mainfast-<check>` + one sticky PR comment + Code Insights report with annotations |
| Blocks a merge with | a required check (branch protection or ruleset), with its expected source set: GitHub Actions (app id 15368) or the Mainfast App (app id 5655650) | "Pipelines must succeed": the failed job and the failed status fail the pipeline. A branch can drop the include, so see [below](#a-passing-pipeline-does-not-prove-mainfast-ran) | a "passing builds" merge check, enforced ("Prevent a merge with unresolved merge checks", Premium). A branch can drop the steps, so see [below](#a-passing-pipeline-does-not-prove-mainfast-ran) |
| Token | `GITHUB_TOKEN` | `MAINFAST_GITLAB_TOKEN`: project access token (`api`; Developer to post statuses, else Reporter), **protected** and masked, so MR pipelines from unprotected branches never see it and run in the no-token mode. Rollcall: `MAINFAST_GITLAB_ROLLCALL_TOKEN`, protected too | `MAINFAST_BITBUCKET_TOKEN`: Repositories read + Pull requests read, which cannot approve (Pull requests write, for the comment, can). Rollcall: `MAINFAST_BITBUCKET_ROLLCALL_TOKEN` (admin), a deployment variable of its own environment |
| Without a token | Rollcall on a public repo only | the job's exit code, its log and the Code Quality report. Nothing posted | the step's exit code, its log and the Code Insights report (through the Pipelines proxy). No status, no comment |
| Hosted App | yes (Enterprise) | no | no |

Setup guides: [GitLab](gitlab.md), [Bitbucket](bitbucket.md).

## What each check means on each host

### Intact

The engine compares each merge commit with git's own re-merge of its parents, so it is the same
check on every host.

- **GitHub**: merge commits in `base..head` of the PR, or `before..after` of a push.
- **GitLab**: merge commits in `origin/<target>..<head>` of the merge request. On a merged-results
  pipeline the head is `CI_MERGE_REQUEST_SOURCE_BRANCH_SHA`, so GitLab's synthetic merge commit is
  never checked. On a push to the default branch: `CI_COMMIT_BEFORE_SHA..CI_COMMIT_SHA`.
- **Bitbucket**: `origin/<destination>..BITBUCKET_COMMIT` on a pull request. Bitbucket merges the
  destination into the clone before a PR pipeline runs; `BITBUCKET_COMMIT` is the PR's own head, so
  that synthetic merge is not checked either. A push names no "before" commit, so on the main branch
  Intact checks what the head commit brought in along its first parent (`HEAD^1..HEAD`: the PR's
  merge commit and the branch behind it).

Report-only by default everywhere (`fail-on: off`). The status stays green on findings until you set
`fail_on: error` (GitLab input) or `--fail-on error` (Bitbucket step).

### Migrations

The engine is git-only, so the same on every host. The re-check of open changes when main moves:

- **GitHub**: the Action on `push` to main fetches `refs/pull/<n>/head`.
- **GitLab**: the job on a push to the default branch lists open MRs (token), fetches
  `refs/merge-requests/<iid>/head` and posts `mainfast/migrations` with
  `ref: refs/merge-requests/<iid>/head`. The status lands in the MR's own pipeline: a green MR
  pipeline turns red when main gets a conflicting migration (seen on gitlab.com, MR !4 below,
  with detached merge request pipelines; with merged results pipelines, which run on
  `refs/merge-requests/<iid>/merge`, check once that it lands in the MR's pipeline).
  The push job itself stays green.
- **Bitbucket**: the same through `pullrequests?q=state="OPEN"`, fetching the source branch (PRs
  from forks are skipped: Bitbucket has no ref for them in the repository). The failed build status
  on the PR's head is what the "passing builds" merge check reads.
- No stale label on GitLab or Bitbucket; the note and the status say it.

### Owners

Each host has its own CODEOWNERS rules, and Owners reads the file the way its host does
(`owners/src/codeowners.ts`, dialects `github`, `gitlab`, `bitbucket`):

| | GitHub | GitLab | Bitbucket Cloud |
| --- | --- | --- | --- |
| File | `.github/CODEOWNERS`, `CODEOWNERS`, `docs/CODEOWNERS` | `CODEOWNERS`, `docs/CODEOWNERS`, `.gitlab/CODEOWNERS` (first found) | `.bitbucket/CODEOWNERS`, plus `.bitbucket/teams.yaml` |
| Read from | the PR's base branch | the MR's target branch | the PR's destination branch |
| Matching | last match wins | last match **in each section**; every section applies | last match wins |
| Sections | none: `[Section]` and `^[Optional]` are invalid lines | `[Section]`, `^[Optional]`, `[Section][2]`, default owners on the header line | none |
| `!pattern` | invalid | excludes paths from its section (GitLab 17.10+) | invalid |
| Owners | `@user`, `@org/team`, email | `@user`, `@group`, `@group/subgroup`, `@@developer`, `@@maintainer`, `@@owner`, email | `@user`, `@workspace/group`, `@teams/name`, email; optional `:all`, `:random(n)`, `:least_busy(n)` |
| Paths | gitignore | as gitignore, except a pattern without a leading `/` matches at any depth even with a `/` inside, and a trailing `/**` matches one level only | gitignore, no `\` escapes |
| Owner checks (with a token) | exists, write access, org membership, team | user exists and is a Developer+ member through the project; group exists and is the project's group, an ancestor or invited; roles always valid | `@teams/` defined in teams.yaml; `@workspace/group` in this workspace. `@user` is not checked: the API no longer looks accounts up by username (the member list has nickname, display name and account id only) |
| Enforcement | "Require review from Code Owners" | code owner approval on a protected branch (Premium) | code owner merge check (Premium) |

So a GitLab file with sections, which Owners flags as invalid on GitHub, is read correctly with
`--platform gitlab` or in a GitLab pipeline. Inline `#` after owners is a problem on GitLab (it has
no inline comments, the owners after `#` still count) and is reported as such.

PR mode: the changed files against the target branch's file, the change's own CODEOWNERS edit
linted separately, the same findings as on GitHub. Scheduled audit: the whole tree. Dormancy runs
on GitHub (it reads GitHub's review search); on GitLab and Bitbucket it is coming soon.

### Evidence

The analysis (agent detection, deleted or weakened tests, claims, size, secrets) is git plus the
change's title, description, author and branch, so it is the same everywhere. "Did tests run on the
head commit" reads the host's own results:

- **GitHub**: check runs and commit statuses of the head.
- **GitLab**: the commit statuses of the head, which are its jobs (newest per name; `allow_failure`
  jobs that failed count as failed tests). The template runs Evidence in `.post`, after your jobs.
- **Bitbucket**: the build statuses of the head plus the steps of this pipeline (Bitbucket posts one
  build status per pipeline, so the steps are what say which tests ran). The template runs Evidence
  in the parallel group after your build and test steps.
- Required checks: GitLab and Bitbucket have none to read. Only `evidence.required_checks` from the
  policy applies.
- Labels: GitLab labels count as on GitHub; Bitbucket pull requests have none.
- No `workflow_run` equivalent: by default a fork MR on GitLab runs in the fork's pipeline with
  the fork's variables, so Evidence there has no token and reports from git alone. If you turn on
  "Run pipelines in the parent project for merge requests from forked projects", the fork's code
  runs with the parent's unprotected variables: keep every Mainfast token protected
  ([GitLab tokens](gitlab.md#the-tokens)) and review the fork's changes before you run it.

### Rollcall

GitHub's "required status checks" do not exist on GitLab or Bitbucket. The question Rollcall asks,
"does anything make a failing check block a merge, and did recent merges wait?", becomes:

| GitHub | GitLab | Bitbucket |
| --- | --- | --- |
| required check never ran / renamed / path-filtered | `mainfast/<check>` missing on merged MRs (`never-ran`, `missing-on-merge`) | the same, on merged PRs' build statuses |
| required check from any source (`unpinned-source`) | a merged MR with no Mainfast result at all, its pipeline file having dropped Mainfast (`merged-without-mainfast`) | the same: no `mainfast-*` build status and no Mainfast Code Insights report (`merged-without-mainfast`) |
| skipped counts as passing | "Skipped pipelines are considered successful" on (`skipped-counts-as-passing`) | (no such setting) |
| no required checks | "Pipelines must succeed" off (`pipeline-not-required`) | no "passing builds" merge check (`builds-not-required`); merge checks not enforced (`merge-checks-not-enforced`, Premium) |
| merged while pending / failing | `merged-while-pending`, `merged-while-failing`, `merged-with-failed-jobs` | `merged-while-pending`, `merged-while-failing` |
| branch protection gaps | default branch not protected, force push allowed, Developers may push | no "prevent rewriting history", no push restriction |
| tracking issue | one issue kept open, updated, closed when clean | none: issues are off in most repositories. The step fails on errors |

Runs on a pipeline schedule (GitLab) or the `mainfast-rollcall` custom pipeline on a schedule
(Bitbucket), with its own token, and refuses to run in a merge request or pull request pipeline,
which runs the change's code. On Bitbucket that token needs repository admin, so it lives in a
deployment environment restricted to the main branch (Premium); without deployment permissions,
keep it out of Bitbucket and run `audit rollcall` locally.

## What does not map one to one

- **Check runs.** GitLab and Bitbucket have none. The status and the job/step are the gate; the MR
  note or PR comment carries the details, and the Code Quality (GitLab) or Code Insights (Bitbucket)
  report carries per-line annotations.
- **"Neutral"**: GitHub's neutral conclusion passes a required check. GitLab and Bitbucket statuses
  are success or failed, so a report-only finding is posted as success with the findings in the
  description and the note. The hosted GitHub App does not use neutral for a check it could not
  finish: when a check gives up (size, time, fetch or retry limits) it posts a **failing** "Not
  checked: <reason>" check run (and a failing `mainfast/migrations` status), so a required check
  blocks. Only in an installation's first 14 days is that neutral. "Not checked: … needs an
  Enterprise key" stays neutral and never blocks, and Intact's own findings stay report-only
  unless `fail-on` is set. In `mainfast ci`, a neutral check run on GitHub counts as skipped, not
  as success.
- **External status checks** (GitLab Ultimate) and **custom merge checks** (Bitbucket, required
  on Premium) are not used: a failing job or build status is enough to block a change that runs
  Mainfast, on every tier. They would be what proves Mainfast ran (next section).
- **Hosted App**: on GitHub; GitLab and Bitbucket coming soon. A GitLab or Bitbucket App is a
  webhook service with OAuth and its own deployment, not a small extension of the GitHub App.
- **Bitbucket without a token**: the Pipelines proxy (`localhost:29418`) answers the Code Insights
  reports API only. Every other call tried (build status, PR comments, PR list, repository, pipeline
  steps) returned 502 on bitbucket.org, 29 Nov 2026.
- **Self-managed GitLab, Bitbucket Data Center**: in GitLab CI the jobs use the server they run on.
  Locally, a token goes to gitlab.com or bitbucket.org, or to the GitLab named by
  `MAINFAST_GITLAB_URL` when it is the remote's own host. Bitbucket Data Center: coming soon.
- **Bitbucket pipes**: not published. A pipe is a Docker image on a public registry; the steps above
  run the same command in a pinned public image instead.

## A passing pipeline does not prove Mainfast ran

On GitHub a required check names the check, so removing the Mainfast workflow leaves the
requirement unmet (as long as the requirement has its source set and workflow changes are
reviewed: a PR's own workflow file runs on `pull_request`). On GitLab and Bitbucket the gate is
the pipeline, and the pipeline comes from the change's own `.gitlab-ci.yml` or
`bitbucket-pipelines.yml`: a change that deletes the Mainfast include or steps has a passing
pipeline, and "Pipelines must succeed" or a minimum number of successful builds lets it merge.
Nothing requires a `mainfast/<check>` status to exist.

- **GitLab**: inject Mainfast with a pipeline execution policy, or require an external status
  check (both Ultimate); require code owner approval for `.gitlab-ci.yml` (Premium).
  [Details](gitlab.md#blocking-merges).
- **Bitbucket**: set the minimum number of successful builds to include the `mainfast-<check>`
  builds, or require them with a custom merge check (Premium); require code owner or default
  reviewer approval for `bitbucket-pipelines.yml`. [Details](bitbucket.md#blocking-merges).
- **Both**: Rollcall reports merges that went through with no Mainfast result at all
  (`merged-without-mainfast`).

## How it was verified

Fixtures: `packages/shared/test/hosts.test.ts` (adapters), `owners/test/dialects.test.ts`,
`rollcall/test/hosts.test.ts`, `cli/test/ci.test.ts` (each check end to end on real git repositories
with the host API on fixtures), `test/platform-templates.test.ts` (the shipped files).

Real runs, 29 Nov 2026, with the templates in this repository and the packed CLI:

- gitlab.com, private test project: Intact failed a merge request whose merge commit dropped main's
  change (status, note, Code Quality); Owners read a sectioned CODEOWNERS, flagged an unowned file
  and an unknown owner; Evidence failed an agent MR (`claude/` branch) that deleted a test, reading
  the `unit-tests` job; Migrations turned a green MR pipeline red when main got a conflicting
  Alembic revision; Rollcall (pipeline schedule) found "Pipelines must succeed" off and an MR merged
  with Intact and Owners failing, and kept one tracking issue.
- bitbucket.org, private test repository: the same Intact, Evidence (reading the "Unit tests" step)
  and Migrations recheck results; Owners read `.bitbucket/CODEOWNERS` with `@teams/` from teams.yaml;
  Rollcall (custom pipeline) found no passing-builds merge check and merge checks not enforced; the
  no-token run posted only the Code Insights report, which is how the proxy's limit was found.
