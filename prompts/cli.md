# Mainfast CLI: install and health check

```text
Create a skill called "mainfast-setup" for this repository. It should:

1. Run `npx mainfast init --dry-run --json` from the repository root and show me which files
   it would write, overwrite or skip.
2. After I confirm, run `npx mainfast init --json` (add `--checks intact,owners` style lists
   if I name checks; never pass --force unless I ask).
3. Run `npx mainfast doctor --json` and summarise `ok`, the installed checks and the `missing`
   list in plain words.
4. List the `next_steps` from the init output. Do not commit, push or change branch protection.

Exit code 1 from doctor means something is missing, not that the command broke.
```
