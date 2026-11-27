# Mainfast Rollcall: required checks that protect nothing

```text
Create a skill called "mainfast-rollcall" that audits this repository's required checks:

1. Run `npx mainfast audit rollcall --json` from the repository root. It needs a GitHub
   origin remote; a private repository also needs GITHUB_TOKEN or GH_TOKEN, and reading
   branch protection needs Administration: read.
2. From `report`, list each required check that never ran, was skipped but counted as passing,
   was renamed, is path-filtered, drifted, or let a merge through while pending.
3. For each one, say which ruleset or branch protection rule names it and what to change.

It reads only and posts nothing. Never edit branch protection or rulesets yourself.
```

In CI, use the Action instead: `mainfast/rollcall@v0` (see [rollcall/README.md](../rollcall/README.md)).
