# Releasing

A release is a tag `vX.Y.Z` on `main`. Pushing the tag runs
[`.github/workflows/release.yml`](.github/workflows/release.yml), which publishes the `mainfast`
CLI to npm. The five Actions are released from the same commit into their own repositories.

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
2. Run `npm run all`, commit with the rebuilt `dist/` bundles, open a pull request and merge it
   once CI passes. `main` takes changes only through pull requests.
3. Tag the merge commit on `main` and push the tag:

   ```bash
   git switch main && git pull
   git tag vX.Y.Z && git push origin vX.Y.Z
   ```

4. The **Release** workflow checks that the tag is on `main`, that `cli/package.json` has the
   tag's version and that the version is not on npm yet. It then runs `npm ci` and `npm run all`,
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
`mainfast/evidence`) from the tagged commit:

1. `cut-public.mjs <dir>` copies what goes public and checks it. Every check must pass.
2. `sync-action-repos.sh <dir>` commits and pushes the cut into the five action repositories.
3. In each action repository, tag the new commit `vX.Y.Z` and move `v0` to it:

   ```bash
   git tag vX.Y.Z && git tag -f v0
   git push origin vX.Y.Z && git push -f origin v0
   ```

4. In this repository, move `v0` to the release tag too:

   ```bash
   git tag -f v0 vX.Y.Z && git push -f origin v0
   ```

Workflows that use `@v0` pick up the new release on their next run.
