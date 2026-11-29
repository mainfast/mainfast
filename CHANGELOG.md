# Changelog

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
