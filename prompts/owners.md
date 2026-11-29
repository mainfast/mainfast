# Mainfast Owners: CODEOWNERS drift

```text
Create a skill called "mainfast-owners" that checks CODEOWNERS:

1. Run `npx mainfast audit owners --json` from the repository root. With a GitHub origin
   remote and GITHUB_TOKEN or GH_TOKEN it runs the full audit (owners who left or lost write
   access, missing teams, dead patterns, dormant owners) on the default branch's CODEOWNERS
   as GitHub has it, not on local edits. Without a token, or with `--offline`, it runs the
   offline lint of the file in the working tree: use that to check an edit before you push.
2. Summarise the errors first, then the warnings, with the CODEOWNERS line for each.
3. Suggest the smallest CODEOWNERS edit that fixes each error. Don't apply it unless I ask.

It posts nothing to GitHub.
```

In CI, use the Action instead, pinned to a release commit as `npx mainfast init` writes it: `mainfast/owners@<commit> # vX.Y.Z`, the commits in the [pinned releases](../README.md#pinned-releases) table (see [owners/README.md](../owners/README.md)). `mainfast/owners@v0` follows every v0 release, but a moved tag then changes what runs in your CI; use it only if you accept that.
