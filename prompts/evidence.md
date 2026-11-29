# Mainfast Evidence: proof behind an agent-written pull request

```text
Create a skill called "mainfast-evidence" that I run on a pull request a coding agent wrote:

1. For a pull request on GitHub, run `npx mainfast audit evidence --pr <number> --json` from
   the repository root (needs a GitHub origin remote and GITHUB_TOKEN or GH_TOKEN). For the
   local branch, fetch main and run `npx mainfast audit evidence --json`; that run skips the
   evidence that comes from CI checks.
2. From `report`, say whether tests ran on the head commit, whether any test was deleted,
   skipped or weakened, whether a "tests pass" claim is backed, and whether workflows or
   .mainfast.yml changed.
3. End with one line: the conclusion, and what proof is missing.

It posts nothing to GitHub. Don't fix the pull request unless I ask.
```

In CI, use the Action instead, pinned to a release commit as `npx mainfast init` writes it: `mainfast/evidence@<commit> # vX.Y.Z`, the commits in the [pinned releases](../README.md#pinned-releases) table (see [evidence/README.md](../evidence/README.md)). `mainfast/evidence@v0` follows every v0 release, but a moved tag then changes what runs in your CI; use it only if you accept that.
