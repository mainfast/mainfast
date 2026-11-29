# Releasing

A release is a tag `vX.Y.Z` on `main`. Pushing the tag runs
[`.github/workflows/release.yml`](.github/workflows/release.yml), which publishes the `mainfast`
CLI to npm. The five Actions and the GitLab components are released first, because `init` writes
their release commits into users' workflows and pipelines ([`cli/src/pins.json`](cli/src/pins.json)).

The order:

1. [Prepare](#release-the-npm-package) the version and changelog, merge.
2. [Release the Actions](#release-the-actions) and [publish the GitLab components](#publish-the-gitlab-components)
   from that commit of `main`.
3. [Pin](#pin-the-actions-in-init) their release commits in `cli/src/pins.json`, merge.
4. [Tag](#release-the-npm-package) that merge commit: npm publishes the CLI.
5. [Deploy the hosted App](#deploy-the-hosted-app) with the tagged engines.

The GitLab job files and the Bitbucket steps run `npx mainfast@X.Y.Z ci <check>`, so they work as
soon as npm has the version. On gitlab.com `init --platform gitlab` writes `component:` lines pinned
to the commit of the Catalog project's `X.Y.Z` tag; elsewhere `include: remote:` lines read
`gitlab/templates/` at the `vX.Y.Z` tag on GitHub, pinned by hash. Bitbucket users copy the steps.
Nothing is published for Bitbucket.

## One-time setup on npmjs.com

The workflow publishes with npm trusted publishing (OpenID Connect): there is no `NPM_TOKEN`
secret. An owner of the npm package does this once:

1. On npmjs.com, open the package `mainfast` > **Settings** > **Trusted publishing**.
2. Choose **GitHub Actions** and fill in:
   - Organization or user: `mainfast`
   - Repository: `mainfast`
   - Workflow filename: `release.yml`
   - Environment: `npm`
3. Save.
4. In the same settings, under **Publishing access**, choose to require two-factor authentication
   and disallow tokens. Trusted publishing keeps working; tokens can no longer publish. Revoke any
   old automation tokens under **Access Tokens**.

Each published version gets a provenance statement that links it to the workflow run.

## One-time setup on GitHub

What stops an unreviewed publish lives in the repository settings, not in the workflow file a
branch could edit:

- **`main`** takes changes only through pull requests, with CI (`all`, from GitHub Actions) passing.
- **The `npm` environment** may be used only by `v*.*.*` tags and needs a reviewer's approval. Only
  the Release workflow's publish job uses it, and npm trusts only that environment.
- **Tags:** release tags `v*.*.*` can be created only by repository admins and never moved or
  deleted; the major tag `v0` can be moved only by admins. The same rulesets protect the five
  action repositories, whose tags users' workflows run.

```bash
# the npm environment: v*.*.* tags only, one required reviewer
gh api -X PUT repos/mainfast/mainfast/environments/npm --input - <<'JSON'
{"reviewers":[{"type":"User","id":<reviewer user id>}],"prevent_self_review":false,
 "deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
JSON
gh api -X POST repos/mainfast/mainfast/environments/npm/deployment-branch-policies -f name='v*.*.*' -f type=tag

# main: pull requests and CI required
gh api -X PUT repos/mainfast/mainfast/rulesets/<id of "protect main"> --input - <<'JSON'
{"name":"protect main","target":"branch","enforcement":"active",
 "conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},
 "rules":[{"type":"deletion"},{"type":"non_fast_forward"},
  {"type":"pull_request","parameters":{"required_approving_review_count":0,"dismiss_stale_reviews_on_push":false,"require_code_owner_review":false,"require_last_push_approval":false,"required_review_thread_resolution":false}},
  {"type":"required_status_checks","parameters":{"strict_required_status_checks_policy":false,"required_status_checks":[{"context":"all","integration_id":15368}]}}]}
JSON

# tags, in mainfast/mainfast and each of the five action repositories
rule() {  # repo name include rules-json bypass-json
  gh api -X POST "repos/mainfast/$1/rulesets" --input - <<JSON
{"name":"$2","target":"tag","enforcement":"active",
 "conditions":{"ref_name":{"include":["$3"],"exclude":[]}},"rules":$4,"bypass_actors":$5}
JSON
}
admins='[{"actor_id":5,"actor_type":"RepositoryRole","bypass_mode":"always"}]'
for repo in mainfast intact migrations rollcall owners evidence; do
  rule $repo "release tags are immutable" 'refs/tags/v*.*.*' '[{"type":"update"},{"type":"deletion"},{"type":"non_fast_forward"}]' '[]'
  rule $repo "release tags created only by admins" 'refs/tags/v*.*.*' '[{"type":"creation"}]' "$admins"
  rule $repo "major tags move only by admins" 'refs/tags/v0' '[{"type":"creation"},{"type":"update"},{"type":"deletion"},{"type":"non_fast_forward"}]' "$admins"
done
```

A published `vX.Y.Z` can never be moved or deleted, by anyone: the immutable ruleset has no bypass.
To withdraw a broken release, publish a new patch version.

## Release the npm package

1. On a branch, bump the CLI and date the changelog:

   ```bash
   npm version X.Y.Z --no-git-tag-version -w cli   # updates cli/package.json and package-lock.json
   ```

   In [CHANGELOG.md](CHANGELOG.md), change `## X.Y.Z (unreleased)` to `## X.Y.Z (YYYY-MM-DD)`.
   Then regenerate the GitLab and Bitbucket files, which carry the version and their hashes:

   ```bash
   UPDATE_TEMPLATES=1 npx vitest run --root . test/platform-templates.test.ts
   ```
2. Run `npm run all`, commit with the rebuilt `dist/` bundles, open a pull request and merge it
   once CI passes. `main` takes changes only through pull requests.
3. Release the Actions and pin them (the two sections below), then tag the pin's merge commit on
   `main` and push the tag:

   ```bash
   git switch main && git pull
   git tag vX.Y.Z && git push origin vX.Y.Z   # an admin: the tag ruleset lets only admins create it
   ```

4. The **Release** workflow checks that the tag is on `main`, that `cli/package.json` has the
   tag's version, that `cli/src/pins.json` pins each action repository's `vX.Y.Z` tag and the
   GitLab Catalog project's `X.Y.Z` tag, and that the version is not on npm yet. It then runs `npm ci` and `npm run all`,
   packs the CLI with the full [LICENSE](LICENSE) text and, in a separate job after a reviewer
   approves the `npm` environment, runs `npm publish --provenance --access public` on that tarball.

Only full versions (`v0.2.0`) start the workflow. Moving `v0` does not.

The workflow has two jobs. `build` runs the checks above, `npm ci`, `npm run all` and the pack, with
no `id-token`. `publish` waits for a reviewer in the `npm` environment (**Actions** > the run >
**Review deployments**), then publishes the packed tarball and nothing else.

There is no manual run: a branch could run an edited copy of the workflow. To retry a release whose
run failed after the tag was pushed, re-run the failed jobs of that tag's run.

The npm tarball carries the full FSL-1.1-ALv2 text: `cli/LICENSE` in git is a one-line pointer,
and the package's `prepack` script copies the root `LICENSE` in while npm packs
(`cli/test/pack.test.ts` checks the tarball).

## Release the Actions

The maintainers' private release tooling lays out and pushes the five action repositories
(`mainfast/intact`, `mainfast/migrations`, `mainfast/rollcall`, `mainfast/owners`,
`mainfast/evidence`) from the merged release commit on `main`:

1. `cut-public.mjs <dir>` copies what goes public and checks it. Every check must pass.
2. `sync-action-repos.sh <dir>` commits and pushes the cut into the five action repositories.
3. In each action repository, tag the new commit `vX.Y.Z` and move `v0` to it:

   ```bash
   git tag vX.Y.Z && git tag -f v0
   git push origin vX.Y.Z && git push -f origin v0
   ```

4. Once the CLI is tagged (step 3 above), move `v0` in this repository to the release tag too:

   ```bash
   git tag -f v0 vX.Y.Z && git push -f origin v0
   ```

Workflows that use `@v0` pick up the new release on their next run. Workflows written by `init`
pin a release commit and change only when the repository changes them.

## Pin the actions in init

On a branch, write each action repository's new `vX.Y.Z` commit into `cli/src/pins.json`
(`version` without the `v`), the Catalog project's `X.Y.Z` commit into `gitlab` (`version`,
`commit`), and the same table in [README.md](README.md#pinned-releases):

```bash
for r in intact migrations rollcall owners evidence; do git ls-remote https://github.com/mainfast/$r.git refs/tags/vX.Y.Z; done
git ls-remote https://gitlab.com/mainfast-ci/mainfast.git refs/tags/X.Y.Z
```

Regenerate `gitlab/example.gitlab-ci.yml`, which carries the commit
(`UPDATE_TEMPLATES=1 npx vitest run --root . test/platform-templates.test.ts`; the templates
themselves do not change), and write the new pins into every README, doc, example and prompt that
shows them (`UPDATE_PINS=1 npx vitest run --root . test/pins.test.ts`). Run `npm run all` and merge. The examples in the action repositories then show the previous release's pins until the next
cut; that is expected (they are pinned either way).

## Publish the GitLab components

The CI/CD Catalog project is [`gitlab.com/mainfast-ci/mainfast`](https://gitlab.com/mainfast-ci/mainfast)
(public, a CI/CD Catalog project, listed at
https://gitlab.com/explore/catalog/mainfast-ci/mainfast). Its `templates/` is a copy of
`gitlab/templates/`, with `gitlab/catalog/README.md` as its README, `gitlab/catalog/gitlab-ci.yml`
as its `.gitlab-ci.yml` and the root `LICENSE`. Its `create-release` job turns an `X.Y.Z` tag (no
`v`, the Catalog needs plain semver) into a release, which publishes that version to the Catalog.

It is published by hand, by a Maintainer of the `mainfast-ci` group, with no credential stored in
CI: `init` pins users' pipelines to the commit of the tag, so whoever can push there can change what
those pipelines run. The project's `main` is protected (Maintainers push, no force push) and every
tag is protected (only Maintainers create one; a protected tag cannot be moved).

From the release commit of `main` (the same one the Actions are cut from), with the neutral
identity, never a personal one:

```bash
git clone https://gitlab.com/mainfast-ci/mainfast.git /tmp/mainfast-catalog
rm -rf /tmp/mainfast-catalog/templates && cp -R gitlab/templates /tmp/mainfast-catalog/templates
cp gitlab/catalog/README.md /tmp/mainfast-catalog/README.md
cp gitlab/catalog/gitlab-ci.yml /tmp/mainfast-catalog/.gitlab-ci.yml
cp LICENSE /tmp/mainfast-catalog/LICENSE
cd /tmp/mainfast-catalog
git add -A && git -c user.name="Mainfast authors" -c user.email=noreply@example.invalid commit -m "X.Y.Z"
git push && git tag X.Y.Z && git push origin X.Y.Z
```

Run the release cut's forbidden-string screen over `/tmp/mainfast-catalog` before pushing (the
files are already public in this repository, so it should find nothing). The tag's pipeline creates
the release and the Catalog lists the version a minute later:

```bash
curl -s https://gitlab.com/api/v4/projects/mainfast-ci%2Fmainfast/releases | jq -r '.[0].tag_name'   # X.Y.Z
git ls-remote https://gitlab.com/mainfast-ci/mainfast.git refs/tags/X.Y.Z                           # the commit to pin
```

## Deploy the hosted App

The hosted GitHub App does not depend on a published package: it bundles the check engines from a
checkout of this repository when it is deployed. A release reaches the App only when the App is
deployed again from the new tag, so every release ends with that deploy, also a patch release that
changes one check.

In the maintainers' private App repository:

1. Check out the release tag in the engine checkout next to it (`git switch main && git pull`
   once the tag is the head of `main`, or `git switch --detach vX.Y.Z`).
2. Set `mainfastEngine` in the App's `package.json` to `X.Y.Z`, run its `npm run all` and merge.
3. Run its production deploy, dry run first. The deploy refuses to build unless the engine
   checkout is exactly at the latest `vX.Y.Z` tag with no local changes, the CLI version and
   `cli/src/pins.json` match `mainfastEngine`, and npm has the same version. After deploying it
   checks that the live App reports `X.Y.Z` (the `x-mainfast-engine` header on `/healthz`).

Until this is done the Actions and the CLI run the new checks and the App the old ones.
