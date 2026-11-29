# AGENTS.md

Notes for coding agents. Two cases: you are setting Mainfast up in someone's repository, or you
are changing this repository.

## Setting Mainfast up in a repository

Everything here is free, needs no key and no account, and runs on the user's machine or in their
own CI (GitHub Actions, GitLab CI or Bitbucket Pipelines). Nothing calls a paid service.

1. Say what you will change before you change it. Preview first:
   `npx mainfast init --dry-run --json` (add `--checks intact,owners` to pick checks).
   On GitLab or Bitbucket, `init` takes the platform from the origin remote; name it with
   `npx mainfast init --platform gitlab --dry-run --json` (or `bitbucket`). An existing
   `.gitlab-ci.yml` or `bitbucket-pipelines.yml` is never edited: init prints the lines to add.
2. After the user agrees: `npx mainfast init --json`. Never pass `--force` unless asked: it
   replaces files that differ. The workflows pin each Mainfast action to a release commit SHA;
   keep it unless the user wants `@v0`, which follows every v0 release.
3. `npx mainfast doctor --json` and report `missing` in plain words.
4. Leave committing, pushing and branch protection to the user. `init` does none of them. When
   they require a Mainfast check on GitHub, suggest GitHub Actions (app id 15368) as its expected
   source; on GitLab and Bitbucket, point to "Blocking merges" in the platform docs, since a
   passing pipeline does not prove Mainfast ran.

Read-only commands: `npx mainfast doctor`, `npx mainfast check` (Intact on this branch's merge
commits) and `npx mainfast audit <rollcall|owners|migrations|evidence>`. Every command takes
`--json`. Exit codes: `0` nothing failed, `1` a finding that fails or something missing, `2` error.

Tokens: only from `GITHUB_TOKEN` or `GH_TOKEN` in the environment (on GitLab
`MAINFAST_GITLAB_TOKEN`, on Bitbucket `MAINFAST_BITBUCKET_TOKEN`), never printed. Never ask the
user to paste a token into the chat. Only `audit rollcall` on a private repository, the full
`audit owners` and `audit evidence --pr <n>` need one. In pipelines, the GitLab token is a
protected variable (merge request pipelines run without it) and the Bitbucket token has read
scopes only, so code on a branch cannot use it to approve: never advise otherwise
([docs/gitlab.md](docs/gitlab.md#the-tokens), [docs/bitbucket.md](docs/bitbucket.md#the-tokens)).

`mainfast ci <check>` is for pipelines only (GitLab CI, Bitbucket Pipelines): it posts statuses and
notes, so do not run it on a user's machine. GitLab and Bitbucket: [docs/platforms.md](docs/platforms.md).

As tools: `npx -y mainfast mcp` is an MCP server over stdio ([docs/mcp.md](docs/mcp.md)).
Prompts that turn each command into a skill: [prompts/](prompts/).

The hosted GitHub App (app.mainfast.dev) is Mainfast Enterprise, by agreement
([contact](https://mainfast.dev/pricing)). Without Enterprise it posts a neutral "Not checked: … needs an Enterprise key" that never
blocks a merge (with Enterprise, a check that gives up on size, time or fetch posts a failing
"Not checked", after the installation's first 14 days). Do not install it for a user to try Mainfast: the Actions do the same checks for free.

## Changing this repository

- npm workspaces: `packages/shared`, the five checks (`intact/`, `migrations/`, `rollcall/`,
  `owners/`, `evidence/`) and `cli/`. Node 20+.
- Engines stay host-neutral. GitLab and Bitbucket go through the adapters in
  `packages/shared/src/hosts.ts`; `cli/src/ci.ts` runs each check in a pipeline. The files in
  `gitlab/` and `bitbucket/` are generated from `cli/src/platform-templates.ts`: run
  `UPDATE_TEMPLATES=1 npx vitest run --root . test/platform-templates.test.ts` after changing it.
- `npm ci`, then `npm run all` (brand check, typecheck, every test, build) before you finish.
  `npm run lint:actions` runs actionlint on the example workflows.
- Commit the rebuilt `dist/` bundles with any source change; CI fails if they differ.
- Every brand string lives in `brand.json`. After editing it, run `npm run brand:sync`.
- Tests never touch the network: global `fetch` throws unless a test mocks it.
- Keep `prompts/`, `docs/mcp.md` and this file in step with the CLI's flags:
  `test/agents.test.ts` checks every `npx mainfast …` command they show.
- No plan or licence checks in anything that runs on the user's side. Licence: FSL-1.1-ALv2
  ([LICENSE](LICENSE)).
