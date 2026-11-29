# Mainfast Intact: check merge commits before you push

```text
Create a skill called "mainfast-intact" that runs before I push a branch:

1. Run `npx mainfast check --json` from the repository root. It checks every merge commit in
   <main>..HEAD. If I name a commit, run `npx mainfast check <sha> --json` instead; for a range,
   `npx mainfast check --range A..B --json`. Pass `--main <branch>` if main isn't the default.
2. Read `report.merges` and `report.summary`. For each merge with findings, show the merge
   commit, the finding (a dropped change or an evil merge), the file and the main commit it
   came from.
3. Say plainly whether it is safe to push. Exit code 1 means a finding at `--fail-on` level or
   above (default: warning); 0 means nothing failed.

Never rewrite history or resolve the merge yourself unless I ask.
```

In CI, use the Action instead, pinned to a release commit as `npx mainfast init` writes it: `mainfast/intact@<commit> # vX.Y.Z`, the commits in the [pinned releases](../README.md#pinned-releases) table (see [intact/README.md](../intact/README.md)). `mainfast/intact@v0` follows every v0 release, but a moved tag then changes what runs in your CI; use it only if you accept that.
