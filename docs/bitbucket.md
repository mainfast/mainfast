# Mainfast on Bitbucket Cloud

The five checks run as steps in your own `bitbucket-pipelines.yml`, on your own build minutes.
Free, no key, no account. How each check maps to Bitbucket: [platforms.md](platforms.md).

## Set up

From the repository root:

```bash
npx mainfast init --platform bitbucket
```

It writes `bitbucket-pipelines.yml` (or, when you already have one, prints the steps to merge into
it) and a starter `.mainfast.yml`. Bitbucket has no remote include, so the steps are copied in. The
full file: [`bitbucket/bitbucket-pipelines.yml`](../bitbucket/bitbucket-pipelines.yml). Each step
runs `npx mainfast@<version> ci <check>` in `node:22` pinned by digest, with a full clone.

- **Pull requests**: your build and test steps first, then Intact, Migrations, Owners and Evidence
  in parallel. Bitbucket stops a pipeline at the first failed step, so a Mainfast finding never
  keeps your tests from running, and Evidence reads their results.
- **Main branch**: Intact, and Migrations, which re-checks every open pull request against the new
  main and fails the stale ones' build status.
- **Custom pipeline `mainfast-audit`**: the full Owners audit. Schedule it weekly: Repository
  settings > Pipelines > Schedules.
- **Custom pipeline `mainfast-rollcall`**: Rollcall alone, in the deployment environment
  `mainfast-rollcall`, which holds its admin token (below). Schedule it weekly on the main branch.

Intact is report-only: add `--fail-on error` to its script line to fail on findings.

## The tokens

A pull request pipeline runs the pull request's own `bitbucket-pipelines.yml`, and a secured
repository variable is available to it: anyone who can push a branch can read it (secured only
hides it from the log; `base64` gets past that). Bitbucket has no protected variable for pull
request pipelines, so the token they see gets the least that works and must not be able to
approve. Rollcall's token is separate.

- `MAINFAST_BITBUCKET_TOKEN`, a secured repository variable (Repository settings > Repository
  variables): a repository access token with **Repositories: Read** and **Pull requests: Read**.
  That is enough for build statuses, Code Insights reports, re-checking open PRs and Evidence, and
  it cannot approve, merge or push. Name the token `Mainfast`: its comments then show as Mainfast.
  - The PR comment needs **Pull requests: Write**, and that scope can also **approve** pull
    requests (Bitbucket ties it to repository write, so it can push too). Leave it out unless you
    want the comment more than that risk. If you add it, count only approvals that the token
    cannot give: use "Minimum number of approvals from default reviewers" (Premium) with default
    reviewers that do not include the token, rather than "Minimum number of approvals", and keep
    "Reset approvals when the source branch is modified" on.
  - Without any token, each step still posts its Code Insights report and fails on findings
    (below): the no-token mode, with nothing to steal.
- `MAINFAST_BITBUCKET_ROLLCALL_TOKEN` (**Repository: Admin**, which branch restrictions need): a
  deployment variable of the `mainfast-rollcall` environment only (Repository settings >
  Deployments; create the environment). Restrict that environment to the main branch with
  deployment permissions (Premium). Without deployment permissions, any branch's pipeline can name
  that environment and read the variable: then do not store an admin token in Bitbucket and run
  `npx mainfast audit rollcall` from your machine instead.

An Atlassian API token works in place of an access token: set `MAINFAST_BITBUCKET_EMAIL` (not
secured) to its account's email for Basic auth, or leave it unset for Bearer. It acts as that
account, with everything the account may do (approving included), so prefer an access token.

With it, each check posts:

- a build status `mainfast-<check>` on the pull request's head commit,
- one comment on the pull request (with Pull requests: Write), updated in place and marked resolved when the findings are gone,
- a Code Insights report `mainfast-<check>` with one annotation per finding.

Without it, each step posts only its Code Insights report, through the Pipelines proxy
(`localhost:29418`, which answers the reports API and nothing else), and fails on findings.
Migrations needs the token to re-check open pull requests, Evidence to read the description and the
pipeline's steps. Rollcall refuses to run in a pull request pipeline.

This is Bitbucket Cloud (bitbucket.org). Bitbucket Data Center, which has a different API, is coming soon.

## Blocking merges

Repository settings > Branch restrictions on the main branch:

- **Minimum number of successful builds** for the last commit, with no failed and no in-progress
  builds. Every Mainfast step's failure, and every failed `mainfast-<check>` build status, then
  counts.
- **Prevent a merge with unresolved merge checks** (Premium). Without it a failing check is only a
  warning next to the merge button.
- **Prevent rewriting history**, and limit who can push directly.

Rollcall reports each of these that is missing.

**This does not prove Mainfast ran.** The pull request pipeline is built from the source branch's
own `bitbucket-pipelines.yml`, so a pull request that deletes the Mainfast steps still gets a
successful build, and "Minimum number of successful builds" counts builds, not which ones. To
close that:

- **Count the Mainfast builds.** With the token, each Mainfast step adds a `mainfast-<check>` build
  status, so set the minimum to the number of builds a normal pull request gets (the pipeline's own
  plus one per Mainfast check): a pull request whose pipeline dropped a step then falls short.
  This stops an accident or an agent, not someone who reads the token and posts the statuses.
- **Require the named builds.** Bitbucket Cloud's built-in check counts builds and cannot name
  them (Bitbucket Data Center's "Required builds" can; it is a different product). A
  [custom merge check](https://support.atlassian.com/bitbucket-cloud/docs/set-up-and-use-custom-merge-checks/)
  (a Forge app; set as required on Premium) can require each `mainfast-<check>` build. Mainfast
  does not ship one; we have not verified a specific app.
- **Review pipeline changes.** Put `bitbucket-pipelines.yml` in `.bitbucket/CODEOWNERS` and turn
  on the code owner merge check (Premium), or make the people who would notice Mainfast going
  missing default reviewers with "Minimum number of approvals from default reviewers".
- **Audit it**: Rollcall reports merged pull requests whose head commit has neither a
  `mainfast-*` build status nor a Mainfast Code Insights report (`merged-without-mainfast`),
  while older and newer merges have one.

## Owners on Bitbucket

Owners reads `.bitbucket/CODEOWNERS` from the destination branch, with `.bitbucket/teams.yaml` for
`@teams/<name>` owners. With the token it checks that `@workspace/group` owners are in this
workspace. `@user` owners are not checked: Bitbucket's API no longer looks accounts up by
username, so Owners says so instead of guessing.

## Locally

```bash
npx mainfast doctor --platform bitbucket
npx mainfast audit owners --platform bitbucket
npx mainfast audit rollcall --platform bitbucket   # needs MAINFAST_BITBUCKET_TOKEN
```
