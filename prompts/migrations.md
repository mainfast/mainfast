# Mainfast Migrations: will this branch fork the migration history?

```text
Create a skill called "mainfast-migrations". When I change database migrations (Alembic,
Django, Prisma, Rails, Flyway, Drizzle or TypeORM):

1. Make sure the main branch is fetched (`git fetch origin main`).
2. Run `npx mainfast audit migrations --json` from the repository root. Add `--main <branch>`
   if main isn't the default branch.
3. Summarise each finding in `report`: the framework, what would fork or reorder once merged,
   the files, and the suggested fix.
4. If `ok` is true and `report.checked` is true, say the ledger stays linear after the merge.
   If `report.checked` is false, say that nothing was checked (no supported migrations found),
   and name any tool in `report.unsupported`.

It posts nothing to GitHub and needs no token.
```

In CI, use the Action instead: `mainfast/migrations@v0` (see [migrations/README.md](../migrations/README.md)).
