# Mainfast

Five checks that stop merges from silently breaking `main`, on GitHub, GitLab and Bitbucket. They
share one config file (`.mainfast.yml`) and are free to use under [FSL-1.1-ALv2](#licence). Each
check runs in your own CI with your own token: as a GitHub Action, a GitLab CI job or a
Bitbucket Pipelines step ([GitLab and Bitbucket](#gitlab-and-bitbucket)). Mainfast Enterprise runs
the same checks as a hosted GitHub App ([how the App works](intact/docs/github-app.md)); the App on
GitLab and Bitbucket is coming soon.

## The five checks

| Check | What it catches | Runs on | Folder |
| --- | --- | --- | --- |
| **Mainfast Intact** | A merge commit that silently dropped main's changes (a conflict "resolved" with `--ours`, a lost hunk) or slipped in an unrelated edit (evil merge) | `pull_request`, `push` | [`intact/`](intact/) |
| **Mainfast Migrations** | Database migrations that would fork or reorder the migration history once merged (Alembic, Django, Prisma, Rails, Flyway, Drizzle, TypeORM); re-checks open PRs when main moves and blocks the stale ones with a commit status | `pull_request`, `push` to main | [`migrations/`](migrations/) |
| **Mainfast Rollcall** | Required checks that do not protect anything: never ran, skipped but counted as passing, renamed, path-filtered, drifted, merged while pending | weekly schedule, `push` to main that changes workflows, `branch_protection_rule`, by hand after a ruleset edit | [`rollcall/`](rollcall/) |
| **Mainfast Owners** | CODEOWNERS drift: files a PR touches that the base branch's CODEOWNERS does not own, mistakes in a PR's own CODEOWNERS edit (before merge), owners who left or lost access, missing teams, dead patterns. The weekly audit also finds dormant owners | `pull_request_target`, weekly schedule | [`owners/`](owners/) |
| **Mainfast Evidence** | Agent-written PRs without proof: tests not run (or skipped) on the head commit, deleted or weakened tests, unbacked "tests pass" claims, edits to workflows or `.mainfast.yml`. By default it gates only agent PRs (other PRs pass as "Not an agent PR"). Its verdict is posted from `pull_request_target` and `workflow_run`, never from the PR's own workflow file, and no PR code is checked out | `pull_request_target`, `workflow_run` | [`evidence/`](evidence/) |

## Install

Each check is its own workflow. The quickest way to add them is `npx mainfast init`
([see below](#set-up-with-one-command)). To do it by hand, copy the example workflow of each check
you want into `.github/workflows/`. Third-party actions in the examples are pinned to full commit
SHAs. The checks run on your own GitHub Actions minutes (free on public repositories; private
ones use your GitHub plan's minutes). Mainfast itself charges nothing for them.

Intact, for example:

```yaml
# .github/workflows/mainfast-intact.yml
name: Mainfast Intact
on:
  pull_request:
permissions:
  contents: read
  checks: write
jobs:
  intact:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha || github.sha }}
          persist-credentials: false
      # Pinned to the v0.5.1 release commit. To follow every v0 release instead, use mainfast/intact@v0.
      - uses: mainfast/intact@278048e7fa618dd1172e139efd0e15601ecfe070 # v0.5.1
        # Report-only by default: a neutral check run, which GitHub counts as passing.
        # `with: { fail-on: error }` fails it on dropped changes; then require "Mainfast Intact".
```

The other checks:

| Check | Workflow to copy | Permissions | Notes |
| --- | --- | --- | --- |
| Migrations | [`mainfast-migrations.yml`](migrations/examples/mainfast-migrations.yml) | `contents: read`, `pull-requests: write`, `statuses: write` | Sets the blocking `mainfast/migrations` commit status; require it in branch protection. |
| Rollcall | [`rollcall.yml`](rollcall/examples/rollcall.yml) | `contents: read`, `pull-requests: read`, `statuses: read`, `checks: write`, `issues: write` | No checkout needed. |
| Owners | [`owners.yml`](owners/examples/owners.yml) | `contents: read`, `pull-requests: write`, `checks: write` | No checkout needed. Runs on `pull_request_target`, so a PR cannot edit the job that judges it. Posts the `Mainfast Owners` check run on each PR; require it (or the job `pr`). An optional `org-token` (Organization > Members: read), used only by the scheduled audit job on the default branch, adds org membership and team checks. |
| Evidence | [`evidence.yml`](evidence/examples/workflows/evidence.yml) | `contents: read`, `checks: write`, `pull-requests: write`, `statuses: read`, `actions: read` | Two jobs, both running the workflow file from the default branch with no checkout of PR code: `pull_request_target` on every PR event, and `workflow_run` after your CI (forks included). |

### Pinned releases

`npx mainfast init` and every example here pin each Mainfast action to the full commit SHA of a
release, like the third-party actions: a new release reaches your workflows only through a change
in your repository, which you review. The moving tag `@v0` (`uses: mainfast/intact@v0`) is the
opt-in alternative: it follows every v0 release without a change on your side, but whoever can
move the tag then decides what code runs in your CI with your workflow's token. Use it only if
you accept that trade-off. The release commits:

<!-- pins:start -->
| Action | v0.5.1 |
| --- | --- |
| `mainfast/intact` | `278048e7fa618dd1172e139efd0e15601ecfe070` |
| `mainfast/migrations` | `3da9abd87cf509ab8bd6f52fea7a0bb02f57db9f` |
| `mainfast/rollcall` | `0e0d7ef12558baec4c1227d01318d1ad54c0ce25` |
| `mainfast/owners` | `67d5bfff56abc34898d5d9d3f46ad43c830d4872` |
| `mainfast/evidence` | `302402357653a166702f9e44a226e2c4cddbc514` |
| `gitlab.com/mainfast-ci/mainfast` (GitLab components, tag 0.5.1) | `559cbedd17f800476660c3b517bda91527500334` |
<!-- pins:end -->

So a pinned line reads `uses: mainfast/intact@278048e7fa618dd1172e139efd0e15601ecfe070 # v0.5.1`.

### Require the checks from a trusted source

A required check is satisfied by any check run or commit status with the same name, unless the
requirement names its source. A pull request can add a job called `Mainfast Intact` to its own
workflow file (workflows run from the PR's branch on `pull_request`), and anyone with write access
can post a `mainfast/migrations` status. So when you require a Mainfast check, set its expected
source: in a ruleset's "Require status checks to pass", pick the source next to each check
(`integration_id` in the API), or in classic branch protection pick it in the check's source menu:

- the Actions: **GitHub Actions** (app id `15368`), which also covers the `mainfast/migrations`
  status the Migrations action posts with the workflow's token;
- the hosted App (Enterprise): the **Mainfast** App (app id `5655650`).

GitHub Actions as the source still accepts a job of the same name from any workflow, so also
require review of changes to `.github/workflows/` (CODEOWNERS with "Require review from Code
Owners"). Rollcall reports a required Mainfast check with no source set (`unpinned-source`).

## GitLab and Bitbucket

The same five checks run in GitLab CI and Bitbucket Pipelines: `npx mainfast init --platform gitlab`
(or `bitbucket`) writes the pipeline config. Each job runs `mainfast ci <check>` and posts the result
the way the host shows it: a commit status and one merge request note on GitLab (plus a Code Quality
report), a build status, one pull request comment and a Code Insights report on Bitbucket. Owners
reads CODEOWNERS with each host's own rules, GitLab's `[Section]` and `^[Optional]` sections
included.

- GitLab: [docs/gitlab.md](docs/gitlab.md). On gitlab.com, CI/CD components from the
  [GitLab CI/CD Catalog](https://gitlab.com/explore/catalog/mainfast-ci/mainfast)
  (`component: gitlab.com/mainfast-ci/mainfast/<check>@<commit>`, the commit below), built from
  [`gitlab/templates/`](gitlab/templates/). Elsewhere, the same files from the release tag with
  `include: remote:`, pinned by hash.
- Bitbucket Cloud: [docs/bitbucket.md](docs/bitbucket.md), with the full
  [`bitbucket-pipelines.yml`](bitbucket/bitbucket-pipelines.yml).
- What each check means on each host, and what does not map one to one: [docs/platforms.md](docs/platforms.md).

On both, "Pipelines must succeed" and Bitbucket's passing-builds check do not prove that Mainfast
ran: a merge request can delete the include or the steps from its own pipeline file and still
have a passing pipeline. [Blocking merges on GitLab](docs/gitlab.md#blocking-merges) and
[on Bitbucket](docs/bitbucket.md#blocking-merges) say how to close that gap, and Rollcall reports
merges that went through without any Mainfast result.

## Set up with one command

Run this from the repository root (it works the same for you and for a coding agent):

```bash
npx mainfast init
```

It writes the workflow files and a starter `.mainfast.yml`, then lists what is left to do, such as
making a check required. It never overwrites a file unless you pass `--force`, and it does not
commit, push or change branch protection.

| Command | What it does |
| --- | --- |
| `mainfast init [--platform github\|gitlab\|bitbucket] [--checks intact,owners] [--dry-run]` | Install the checks in this repository |
| `mainfast doctor` | What is installed, whether the config parses, what is missing |
| `mainfast check` | Run Intact on the merge commits in this branch, before you push |
| `mainfast audit <rollcall\|owners\|migrations\|evidence>` | Run one check locally; it only reads |
| `mainfast ci <check>` | In a GitLab CI job or Bitbucket Pipelines step: run one check and post its result |

Every command takes `--json`. Exit codes: `0` nothing failed (warnings may still be listed), `1` a
finding that fails or something missing, `2` error. The token comes from `GITHUB_TOKEN` or
`GH_TOKEN` (on GitLab `MAINFAST_GITLAB_TOKEN`, on Bitbucket `MAINFAST_BITBUCKET_TOKEN`) and is never
printed.

The same commands are available to any MCP client as tools, over stdio, with no key. In Claude
Code: `claude mcp add mainfast -- npx -y mainfast mcp`. Cursor and most other clients:

```json
{
  "mcpServers": {
    "mainfast": { "command": "npx", "args": ["-y", "mainfast", "mcp"] }
  }
}
```

VS Code, Codex and the token setup: [`docs/mcp.md`](docs/mcp.md).

`mainfast init` sets up the Actions. The hosted GitHub App is the other option, as part of
[Enterprise](#plans): it needs no workflow files.

## Use it from your coding agent

[`prompts/`](prompts/) has one short prompt per check and one for the CLI. Paste one into any
coding agent to turn the invocation into a reusable skill or command, for example "Create a
skill that runs `npx mainfast audit owners --json` and summarizes the errors". The MCP server
([`docs/mcp.md`](docs/mcp.md)) gives the agent the same commands as tools. Agents working in this
repository: [`AGENTS.md`](AGENTS.md).

## One config file

Everything lives in `.mainfast.yml` at the repository root, one section per check. Each
check reads only its own section and ignores the others without a warning; an unknown
top-level key is an error, so a typo like `intakt:` never quietly switches a check back to
its defaults. Checks read the file from the base branch, so a pull request cannot loosen
its own check. Reference: [`docs/config.md`](docs/config.md); JSON Schema for editors:
[`schema/mainfast.schema.json`](schema/mainfast.schema.json); a full example:
[`schema/example.mainfast.yml`](schema/example.mainfast.yml).

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/mainfast/mainfast/main/schema/mainfast.schema.json
version: 1
extends: acme/.github:mainfast/base.yml@main   # org-wide shared config (optional)
intact:
  ignore: ["dist/"]
migrations:
  outOfOrder: { rails: warning, prisma: error }
evidence:
  apply_to: agents
```

## Plans

There are two plans.

**Free & source available**: all of the code, under [FSL-1.1-ALv2](#licence). The five GitHub
Actions, the GitLab jobs and Bitbucket steps, the CLI and the MCP server run in your own CI and
on your own machine, for everyone, at
any size. No key, no account, no plan check, and nothing about licensing ever changes a result.
Org-wide shared config (`extends:`) is included.

**Enterprise**: the parts we host for you, sold per organization as a monthly subscription.
[Contact us](https://mainfast.dev/pricing) to set it up.

| Enterprise includes | |
| --- | --- |
| **The hosted GitHub App** | One install, no workflow files, config from the base branch ([how the App works](intact/docs/github-app.md)) |
| **Dashboard** | Findings and trends per organization and repository |
| **Alerts** | Slack and email for a drop on main, a stale migration ledger, a required check that stopped reporting, or a dormant code owner |
| **Cached results** | A merge commit found clean is not checked twice |
| **Support** | Answers to issues within one business day |

Reading policy from the base branch is the default for every check, in both plans, because a
check a PR can switch off is not a check.

## Report a problem

Found a bug or a false positive, or want something added? [Open an issue](https://github.com/mainfast/mainfast/issues),
for any of the five checks. You don't need a key or a subscription. Issues are public, so leave out private
code and secrets; report security problems as [SECURITY.md](SECURITY.md) describes.

## Repository layout

npm workspaces, one toolchain (TypeScript 5.9, `@types/node` 22, Vitest 5, esbuild 0.28,
Node 20+; the Actions run on `node24`):

```
brand.json                 every brand string (names, check names, comment markers, action refs)
packages/shared/           @mainfast/shared: GitHub client, host adapters (GitHub, GitLab,
                           Bitbucket), Actions I/O, fixture fetch, globs,
                           brand, .mainfast.yml loader + extends, Markdown escaping,
                           sticky comments owned by the token's login
intact/ migrations/ rollcall/ owners/ evidence/
  action.yml               runs dist/index.cjs
  dist/index.cjs           the Action (committed, self-contained)
  dist/cli.cjs             the CLI
  dist/lib.cjs             the library
gitlab/templates/          the GitLab jobs: CI/CD Catalog components (or include: remote:)
gitlab/catalog/            README and release job of the GitLab CI/CD Catalog project
bitbucket/                 the Bitbucket Pipelines steps, as a full bitbucket-pipelines.yml
schema/                    .mainfast.yml JSON Schema + full example
docs/config.md             .mainfast.yml reference
docs/mcp.md                the MCP server: tools, and how to add it to a coding agent
docs/platforms.md          GitHub, GitLab and Bitbucket: what each check means on each host
docs/gitlab.md, docs/bitbucket.md   setup on GitLab and Bitbucket
scripts/sync-brand.mjs     rewrites action.yml / package.json / examples / LICENSE pointers
prompts/                   copy-paste prompts for coding agents, one per check and one for the CLI
AGENTS.md                  notes for coding agents working in or with this repository
RELEASING.md               how a release is tagged and published (npm trusted publishing)
test/                      suite tests: brand drift, schema vs parsers
```

```bash
npm install
npm run all            # brand check, typecheck, every package's tests + suite tests, build
npm run brand:sync     # after editing brand.json
npm run lint:actions   # actionlint on every example workflow
```

## Licence

Mainfast is under the Functional Source License, Version 1.1, with Apache 2.0 as the Future
License ([FSL-1.1-ALv2](LICENSE)). In plain words:

- You may use, copy, modify and run it, including in your company and for your clients' systems.
- You may not sell it or offer it, or a substitute for it, as a competing product or service.
- Every release becomes Apache-2.0 two years after it is published.
- Contributions are welcome ([CONTRIBUTING.md](CONTRIBUTING.md)).

The [LICENSE](LICENSE) file is what applies; this summary is not legal advice. Versions released
before 27 November 2026 (v0.1.3 and earlier) were MIT-licensed; from v0.2.0 on the code is under
FSL-1.1-ALv2. Third-party code: [`LICENSES.md`](LICENSES.md).
