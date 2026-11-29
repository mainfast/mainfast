# Releasing

A release is a tag `vX.Y.Z` on `main`. Pushing the tag runs
[`.github/workflows/release.yml`](.github/workflows/release.yml), which publishes the `mainfast`
CLI to npm. The five Actions are released into their own repositories first, because `init`
writes their release commits into users' workflows ([`cli/src/pins.json`](cli/src/pins.json)).

The order:

1. [Prepare](#release-the-npm-package) the version and changelog, merge.
2. [Release the Actions](#release-the-actions) from that commit of `main`.
3. [Pin](#pin-the-actions-in-init) their release commits in `cli/src/pins.json`, merge.
4. [Tag](#release-the-npm-package) that merge commit: npm publishes the CLI, then the same workflow
   [publishes the GitLab components](#publish-the-gitlab-components) to the CI/CD Catalog.
5. Check that the Catalog lists the version.
6. [Deploy the hosted App](#deploy-the-hosted-app) with the tagged engines.

The GitLab job files and the Bitbucket steps run `npx mainfast@X.Y.Z ci <check>`, so they work as
soon as npm has the version. `init --platform gitlab` writes `component: …@X.Y.Z` lines, which work
once the Catalog has `X.Y.Z`; `include: remote:` reads `gitlab/templates/` at the `vX.Y.Z` tag on
GitHub. Bitbucket users copy the steps. Nothing is published for Bitbucket.

## One-time setup on npmjs.com

The workflow publishes with npm trusted publishing (OpenID Connect): there is no `NPM_TOKEN`
secret. An owner of the npm package does this once:

1. On npmjs.com, open the package `mainfast` > **Settings** > **Trusted publishing**.
2. Choose **GitHub Actions** and fill in:
   - Organization or user: `mainfast`
   - Repository: `mainfast`
   - Workflow filename: `release.yml`
   - Environment: leave empty
3. Save.
4. Optional, once a release has gone through: in the same settings, under **Publishing access**,
   choose to require two-factor authentication and disallow tokens. Trusted publishing keeps
   working; tokens can no longer publish.

Each published version gets a provenance statement that links it to the workflow run.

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
   git tag vX.Y.Z && git push origin vX.Y.Z
   ```

4. The **Release** workflow checks that the tag is on `main`, that `cli/package.json` has the
   tag's version, that `cli/src/pins.json` pins each action repository's `vX.Y.Z` tag and that
   the version is not on npm yet. It then runs `npm ci` and `npm run all`,
   packs the CLI with the full [LICENSE](LICENSE) text and runs
   `npm publish --provenance --access public`.

Only full versions (`v0.2.0`) start the workflow. Moving `v0` does not.

**A tag that already exists** (for example one pushed before trusted publishing was set up): in
the repository, open **Actions** > **Release** > **Run workflow**, keep the branch `main` and enter
the tag, such as `v0.2.0`. It runs the same checks on that tag and publishes it.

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
(`version` without the `v`), and the same table in [README.md](README.md#pinned-releases):

```bash
for r in intact migrations rollcall owners evidence; do git ls-remote https://github.com/mainfast/$r.git refs/tags/vX.Y.Z; done
```

Run `npm run all` and merge. This changes only the CLI and the README, so a cut of the tag gives
the action repositories the same files they already have (`sync-action-repos.sh` says
"no change" for each).

## Publish the GitLab components

The CI/CD Catalog project is [`gitlab.com/mainfast-ci/mainfast`](https://gitlab.com/mainfast-ci/mainfast)
(public, a CI/CD Catalog project, listed at
https://gitlab.com/explore/catalog/mainfast-ci/mainfast). Its `templates/` is a copy of
`gitlab/templates/`, with `gitlab/catalog/README.md` as its README, `gitlab/catalog/gitlab-ci.yml`
as its `.gitlab-ci.yml` and the root `LICENSE`. Its `create-release` job turns an `X.Y.Z` tag (no
`v`, the Catalog needs plain semver) into a release, which publishes that version to the Catalog.

**Automatic.** The `gitlab-catalog` job of the **Release** workflow runs after npm publishes: it
copies those files from the `vX.Y.Z` tag, commits them as `Mainfast authors
<noreply@example.invalid>`, pushes `main` and the tag `X.Y.Z`. It authenticates with the
repository secret `GITLAB_CATALOG_DEPLOY_KEY`, the private half of an SSH deploy key with write
access to that one project (Settings > Repository > Deploy keys), which is also allowed to push to
its protected `main` (Settings > Repository > Protected branches). A version already tagged there
is left alone, so re-running the workflow is safe.

After the workflow, check the tag's pipeline and the Catalog:

```bash
curl -s https://gitlab.com/api/v4/projects/mainfast-ci%2Fmainfast/releases | jq -r '.[0].tag_name'   # X.Y.Z
```

**By hand**, if the job failed or the key was rotated away, from a checkout of the `vX.Y.Z` tag
with an account that has the Maintainer role in the `mainfast-ci` group (commit as the neutral
identity above, never a personal one):

```bash
git clone https://gitlab.com/mainfast-ci/mainfast.git /tmp/mainfast-catalog
rm -rf /tmp/mainfast-catalog/templates && cp -R gitlab/templates /tmp/mainfast-catalog/templates
cp gitlab/catalog/README.md /tmp/mainfast-catalog/README.md
cp gitlab/catalog/gitlab-ci.yml /tmp/mainfast-catalog/.gitlab-ci.yml
cp LICENSE /tmp/mainfast-catalog/LICENSE
cd /tmp/mainfast-catalog
git -c user.name="Mainfast authors" -c user.email=noreply@example.invalid commit -am "X.Y.Z"
git push && git tag X.Y.Z && git push origin X.Y.Z
```

To rotate the key: generate a new ed25519 key pair, add the public half as a deploy key with write
access, allow it to push to `main`, put the private half in `GITLAB_CATALOG_DEPLOY_KEY`
(`gh secret set GITLAB_CATALOG_DEPLOY_KEY -R mainfast/mainfast < key`), delete the old key.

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
