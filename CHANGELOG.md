# Changelog

## 0.5.1 (2026-11-29)

- The Migrations re-check on GitLab, Bitbucket and GitHub lists every open merge or pull request,
  past the API client's page cap (it stopped at 20 pages on GitLab and Bitbucket, 10 on GitHub). A
  list that does not end is an error, so no verdict is posted for part of it.
- Docs: `docs/config.md` lists the new Evidence flags (`touched_gitattributes`, `diff_hidden`,
  `touched_build_scripts`, `pr_not_fully_inspected`), the `test_check_apps` and
  `test_check_workflows` options and the `build_scripts` and `attributes` path categories. The
  README says the Owners and Evidence examples run on `pull_request_target` (the Owners job to
  require is `pr`) and keep the org token in the scheduled audit job.

## 0.5.0 (2026-11-29)

Security fixes from an external review of the whole estate. To upgrade, point your pinned
commits at the 0.5.0 ones in the [pinned releases](README.md#pinned-releases) table, and on GitLab
and Bitbucket at `mainfast@0.5.0`.

- **Intact fails closed on a merge it cannot check.** An octopus merge (three or more parents) is
  no longer "intact": it exits 2 whatever `fail-on` says, the check run fails, and the report says
  the merge was not checked. Merge one branch at a time.
- **Intact ignores the branch's `.gitattributes`.** Every diff and re-merge reads attributes from
  the empty tree (`--attr-source`, git 2.42+; on older git it runs without a work tree) with
  `--text --no-textconv`, so `-diff`, `binary`, `merge=ours` or a textconv driver added by a pull
  request can no longer hide a dropped change. Binary files are recognised by the content of the
  merge base's version, never the branch's or the merge's, and a conflicted binary file resolved to
  a third version is an error. `linguist-generated` and generated-file headers count only when the
  merge base has them. git older than 2.36 is refused rather than checked through a work tree.
- **Intact grades a dropped change by where it came from.** A parent that already contains main's
  tip is the main side, and a change made by a commit already on main is main's change (an error)
  even when it reached the merge through the branch parent.
- **Intact's report escapes everything it did not write.** Paths, commit subjects, author names,
  notes and errors go through the shared escaping: one line each, no Markdown or HTML, no mentions.
  The plain-text log is printed with workflow commands stopped.
- **No mentions, links or quick actions in any check's comments.** The shared escaping breaks every
  `@`-mention form (GitHub, GitLab `@all` / `@_name`, Bitbucket `@{id}`) and bare URLs, and every
  GitLab merge request note Mainfast posts has no line that starts with `/`, so text from a branch
  cannot run `/approve` or `/merge` as the Mainfast bot.
- Intact checks merge queues (`merge_group`), and errors instead of falling back to the branch's own
  `.mainfast.yml` when the base commit cannot be read (also in `mainfast ci intact`).
- `mainfast ci` reads a neutral GitHub check run as skipped, not success.
- **Release:** only a pushed `vX.Y.Z` tag starts the Release workflow (no manual runs). `npm ci`, the
  tests and the pack run in a job without `id-token`; a second job in the `npm` environment (tags
  only, reviewer required) publishes the packed tarball and runs nothing else. Release tags are
  immutable and only admins create them or move `v0`, here and in the five action repositories.
  Release tools are pinned by version and digest.
- Docs, examples, prompts and `init` show each Mainfast action pinned to a release commit first;
  `@v0` is an explicit opt-in, with its trade-off. The Intact example checks out with
  `persist-credentials: false`; the Migrations example says why it keeps credentials.
- **GitLab:** `MAINFAST_GITLAB_TOKEN` is a protected variable, so a merge request pipeline from an
  unprotected branch cannot read it; there the checks run in no-token mode (exit code and Code
  Quality). The docs give the least-privilege roles and warn about fork pipelines.
  **Bitbucket:** `MAINFAST_BITBUCKET_TOKEN` stays read-only, because "Pull requests: Write" can
  approve. `init`, the templates and the Catalog README say the same.
- **GitLab and Bitbucket:** a passing pipeline does not prove Mainfast ran, since a merge request
  can remove the checks from its own pipeline. The docs and `init` say how to require them
  (pipeline execution policies or external status checks, code owners on the pipeline file, named
  builds), and Rollcall reports `merged-without-mainfast` (error) for a merge whose head has no
  Mainfast result at all.
- **GitHub:** the docs say to require Mainfast checks with an expected source (GitHub Actions,
  15368, or the Mainfast App, 5655650), and Rollcall warns `unpinned-source` when a required Mainfast
  check has none. `docs/config.md` now states exactly what "read from the base" guarantees.
- The hosted App posts a failing "Not checked" when a check gives up (size, time, fetch, retries)
  after an installation's first 14 days, instead of a neutral result a pull request could force.
- **Migrations:** a push to main re-checks every open pull request, not just the newest 50. A pull
  request that cannot be checked gets an `error` status instead of keeping an old success, and no
  status is posted for a main that moved during the run; a pull request check whose main moved
  posts `pending`, never `success`. `max-prs` defaults to 0 (all).
- **Migrations:** the Alembic and TypeORM parsers run in linear time, a migration file over 256 KB
  in a pull request is an error (`file-too-large`), and each pull request has a 120 s budget in
  the re-check. `fail-on: warning` now fails the `mainfast/migrations` status too, as it fails the
  step.
- **Evidence:** git diffs ignore the pull request's `.gitattributes`, textconv and external diff
  (git 2.42+; older git falls back to the API diff in the Action and is an error in the CLI). New
  flags `touched_gitattributes` and `diff_hidden` (both fail) catch a pull request that hides its
  own diff.
- **Evidence:** the default tamper paths cover GitLab CI includes (`.gitlab/**`),
  `bitbucket-pipelines.yml`, Travis, Drone, AppVeyor and Woodpecker, GitLab and Bitbucket
  CODEOWNERS and `teams.yaml`. New `touched_build_scripts` (fail) covers Makefile, justfile,
  Taskfile, noxfile, setup.py and `package.json` script changes, judged by comparing both versions
  of the file (unreadable counts as changed). `pyproject.toml`, `setup.cfg`, `pom.xml` and
  `build.gradle` count as test config.
- **Evidence:** the example workflow posts its verdict only from `pull_request_target` and
  `workflow_run`, with no checkout. **Move any `pull_request` Evidence job**: it runs the pull
  request's own workflow file. New `test_check_apps` and `test_check_workflows` pin test checks to
  an app or a workflow file (commit statuses then never count), and another app's later run no
  longer replaces a GitHub Actions result.
- **Evidence:** a pull request with more than 250 commits or 3,000 files fails
  (`pr_not_fully_inspected`) and is judged as an agent PR; `apply_to: all` is the enforcing mode.
  A coverage file is read only from inside the workspace, never through a symlink, and never from
  a path the pull request changes.
- **Required checks** (Evidence, Rollcall): a check pinned to an app is decided by that app's runs
  only; same-named statuses and other apps' runs no longer satisfy it.
- **Owners:** checks every changed file up to GitHub's 3,000 (it stopped at 1,000) and fails with
  `too-many-files` past that, never "every changed file has a code owner". The examples run the
  pull request job on `pull_request_target` with no checkout (rename a required `owners` job to
  `pr`), and keep the org token or App key in a scheduled audit job on the default branch. A
  GitLab `[z-a]` range is a syntax finding, and nested `**` patterns match in linear time.

## 0.4.1 (2026-11-29)

- The GitLab checks are in the GitLab CI/CD Catalog:
  [gitlab.com/explore/catalog/mainfast-ci/mainfast](https://gitlab.com/explore/catalog/mainfast-ci/mainfast).
  On a gitlab.com origin, `mainfast init --platform gitlab` includes them as components pinned to
  the commit of the release tag (`component: gitlab.com/mainfast-ci/mainfast/<check>@<commit> # 0.4.1`,
  the commit from `cli/src/pins.json`), so a moved tag changes nothing. Anywhere else (self-managed
  GitLab, no origin) it writes the remote includes from GitHub pinned by `integrity:`, as in 0.4.0;
  `--include remote|component` chooses. Components are always named on `gitlab.com`, never
  `$CI_SERVER_FQDN`, which would resolve on a self-managed server. `gitlab/example.gitlab-ci.yml`
  shows the components, `gitlab/example-remote.gitlab-ci.yml` the remote includes. The checks
  themselves are unchanged.
- The Release workflow checks that the Catalog project's `X.Y.Z` tag is the commit `pins.json` pins.

## 0.4.0 (2026-11-29)

GitLab and Bitbucket. The five checks run in GitLab CI and Bitbucket Pipelines, with the same engines
as the GitHub Actions. What each check means on each host: [docs/platforms.md](docs/platforms.md).

- `mainfast ci <check>` runs one check in a GitLab CI job, a Bitbucket Pipelines step or a GitHub
  Actions job, on the merge request or pull request the pipeline is for, and posts the result.
  GitLab: a `mainfast/<check>` commit status in the pipeline, one merge request note kept up to
  date, a Code Quality report (`--codequality`). Bitbucket: a `mainfast-<check>` build status, one
  pull request comment, a Code Insights report with annotations. The exit code fails the job.
- GitLab job files in `gitlab/templates/`, included with `include: remote:` from the release tag and
  pinned by `integrity:`; they are CI/CD components too, for the GitLab CI/CD Catalog
  (`gitlab.com/mainfast-ci/mainfast/<check>`). Bitbucket steps in
  `bitbucket/bitbucket-pipelines.yml`: your tests first, then the checks in parallel.
- `mainfast init --platform gitlab|bitbucket` writes `.gitlab-ci.yml` or `bitbucket-pipelines.yml`
  (an existing one is never edited: init prints what to add). The platform defaults to the origin
  remote's host. `doctor` and `audit` take `--platform` too; on GitLab and Bitbucket `audit rollcall`
  audits the merge settings and `audit owners` reads CODEOWNERS with that host's rules.
- Owners reads CODEOWNERS in three dialects. GitLab: `CODEOWNERS`, `docs/` or `.gitlab/`,
  `[Section]`, `^[Optional]`, `[Section][n]`, default section owners, `!` exclusions, groups,
  subgroups and `@@role` owners, the last match in each section. Bitbucket: `.bitbucket/CODEOWNERS`
  with `@teams/` owners from `teams.yaml` and reviewer strategies. On GitHub nothing changes:
  GitLab sections are still invalid lines there.
- Migrations re-checks open merge requests and pull requests when main moves: on GitLab into the
  MR's own pipeline (which turns red), on Bitbucket as the PR head's build status.
- Rollcall on GitLab: "Pipelines must succeed", "Skipped pipelines are considered successful", the
  default branch's protection, and merged MRs that lacked or failed a Mainfast status, with one
  tracking issue. On Bitbucket: the passing-builds merge check, enforced merge checks, history and
  push restrictions, and merged PRs.
- Evidence reads test results from GitLab jobs and Bitbucket pipeline steps on the head commit.
- The hosted App stays GitHub only.

## 0.3.1 (2026-11-29)

Migrations:

- TypeORM: the migration name is read only from the migration class's own `name` field, else its class name, as TypeORM does (`migration.name || migration.constructor.name`). A `name = '…'` inside a comment or an SQL string, or inside up() or down(), was taken for the migration name and reported as `name-without-timestamp`.

## 0.3.0 (2026-11-29)

Fixes from setting Mainfast up on a real repository. Every check that `init` tells you to require is now posted on every pull request, so requiring it never leaves an ordinary PR waiting.

- `mainfast init` pins each Mainfast action to the full commit SHA of the release it ships with, with the tag as a comment (`mainfast/intact@<sha> # v0.3.0`), like the third-party actions in the templates. A comment above each line says how to follow every v0 release with `@v0` instead.
- `init` next steps: only names that exist on every PR (`Mainfast Owners` or the job `owners`, `Mainfast Evidence`, `mainfast/migrations`). Intact is listed apart: it is report-only as installed, so it says to set `fail-on: error` before requiring `Mainfast Intact`. The CODEOWNERS step appears only when there is no CODEOWNERS file, the Evidence `workflows: [CI]` step only when no workflow is called `CI` (it names the ones there are), and a step says when Migrations finds nothing to check.
- `init --dry-run --json` lists files under `would_write` and `would_overwrite`; `written` and `overwritten` stay empty, since nothing is written.
- Workflow files written by `init` no longer start with "# Copy to …". The example workflows are named `Mainfast Rollcall`, `Mainfast Owners` and `Mainfast Evidence` (were "Required-check audit", "Code owners" and "Evidence"), so they group in the Actions tab. Job ids and check names are unchanged.
- `mainfast doctor` runs each check's own reading of its section, so a mistyped key such as `owners.requireOwner` is reported instead of "parses". It warns when Migrations is installed but finds no migrations it can read.

Intact:

- The `Mainfast Intact` check run is posted on every run, with `success` ("No merge commits, nothing to check") on a PR without merge commits. Before, it was only posted when there were merge commits, so requiring it blocked every ordinary PR.
- The example workflow runs on `pull_request` only. The `push` trigger ran the check a second time for the same commit on a branch with a PR; it is still there as a comment for branches without one.

Owners:

- Posts a `Mainfast Owners` check run on each PR (needs `checks: write`, now in the example workflow; input `check-run: false` turns it off). Without the permission the job result still stands.
- A file the PR adds together with the CODEOWNERS line that owns it is a warning (`owned-after-merge`), not an error, as the comment already said "owned once merged". Paths the PR's CODEOWNERS does not cover stay errors.
- A PR from a branch of the same repository counts as trusted whatever `author_association` says. The event payload says `CONTRIBUTOR` for an org member whose membership is private, so an org admin's PR read as "from a fork or an author without write access".
- `dormant-owner` also counts PRs the owner opened, so the only maintainer of a repository, who cannot review their own PRs, is not reported as dormant.

Migrations:

- TypeORM: `<13-digit timestamp>-Name.ts` migration classes. `duplicate-name` and `name-without-timestamp` are errors (TypeORM refuses to load them), `duplicate-timestamp` is a warning, and `out-of-order` is a warning by default (TypeORM still runs an older migration).
- When no migrations of a supported framework are found, the CLI says "nothing checked", the comment says "Nothing was checked" and the commit status says "No migrations found for a supported framework: nothing checked" instead of "Migrations consistent with main". The report has `checked: false` and names a tool it does not read (Knex, Sequelize, Liquibase, Ecto, golang-migrate or dbmate) under `unsupported`.

## 0.2.0 (2026-11-27)

- Licence: from this version on, the code is under FSL-1.1-ALv2 (Functional Source License, Version 1.1, Apache 2.0 Future License). Versions released before 27 November 2026 (v0.1.3 and earlier) stay MIT.
- The Actions and the CLI are free with no key: the plan notice, the contributor count, the `license` input and the `MAINFAST_LICENSE` key check are gone. A workflow that still passes `license:` gets GitHub's "unexpected input" warning and runs as before; remove the line.
- The hosted GitHub App is now Mainfast Enterprise, set up by agreement.
- `prompts/`: copy-paste prompts that turn each check and the CLI into a skill for your coding agent.

## 0.1.3 (2026-11-08)

- The plan notice says where to find the key, and offers the hosted App instead.

## 0.1.2 (2026-11-08)

- `mainfast` CLI: clearer help, error and report text, American spelling, real plurals.

## 0.1.1 (2026-11-08)

First release of Mainfast Intact, Migrations, Rollcall, Owners and Evidence.

- `mainfast`: one command for people and agents, `npx mainfast init|doctor|check|audit`, with `--json`, and `mainfast mcp`, an MCP server over stdio with the same tools.
- Evidence: coverage paths from `.mainfast.yml` are read only from inside the repository, not through a symlink or `..`. The `coverage-files` input and `--coverage` are unchanged.

Rollcall:

- A path-filtered required check is no longer also reported as `stopped-reporting`.
- `protection-drift` no longer fires when only one layer pins a check to an app, which GitHub does by itself in classic branch protection.
- `merged-while-pending` now catches a check that was running when the PR merged and finished later. Before, it only fired if the check was still unfinished when the audit ran. If that check later failed, it's reported here rather than as `merged-with-failure`.
- Branches protected only by rulesets no longer get a note saying classic required checks are unknown.
- A job named only by an expression (`name: ${{ matrix.x }}`) no longer counts as producing every required check, which blamed it for checks it has nothing to do with.
- `stopped-reporting` and `renamed` no longer count open PRs that simply have not run a check yet. Open PRs count only when nothing has merged for 7 days, as a warning.
- `renamed` now needs a similar name; any job added since no longer qualifies.
- `ruleset-not-enforced` only reports rulesets that target the audited branch.
- `not-on-pull-request` no longer fires on `workflow_call` reusable workflows.
- `${{ matrix.x }}` in a job name now resolves to the values the matrix lists, so `Check ${{ matrix.file }}` is no longer taken to produce `Check all requirements`.
- `conditional-job` no longer fires when the condition always holds on a PR into this repository (the event name, the repository, empty dispatch inputs).
- `path-filtered` and `not-on-pull-request` no longer fire when another job covers PRs into this branch, or for two filtered workflows that report on every sampled PR. `ambiguous-name` no longer fires when one job runs only in the merge queue and the other never does.
- `merged-with-failure` ignores a failure only when every failing source arrived after the merge, and lists those in the report's notes.
- Open PRs only count as `stopped-reporting` when the branch itself has stopped moving, so a mirrored repository does not read as blocked.

Migrations:

- Django apps with a custom `AppConfig.label` no longer read as having every migration as a leaf. The label comes from `apps.py`, or else from the migrations' own dependencies.
- Django dependencies on a migration that a squash replaces now resolve to the squash. Migrations with no number in their file name now count.

Owners:

- Logins ending in a hyphen, which GitHub allows for older accounts, are no longer reported as `invalid-line`.

Intact:

- A blobless partial clone now gives the same result as a full clone. A blob that cannot be fetched is reported as an error, where it used to read as a missing file.
- The Action is report-only by default (`fail-on: off`): findings appear as annotations and a neutral check run, and the job passes. Set `fail-on: error` to block on dropped changes, or `warning` to also block on evil merges and partial drops. The CLI still defaults to `warning`.
- Warnings below the `fail-on` level no longer show as "intact" with a success check run.
- Dropped version bumps and changes to generated files are warnings, not errors. Lockfiles, CI workflows and Docker image files stay errors.
- Back-merges that reached main through a pull request are no longer reported with their sides swapped.
