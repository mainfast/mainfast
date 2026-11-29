# AGENTS.md

Notes for coding agents. Two cases: you are setting Mainfast up in someone's repository, or you
are changing this repository.

## Setting Mainfast up in a repository

Everything here is free, needs no key and no account, and runs on the user's machine or in their
own GitHub Actions. Nothing calls a paid service.

1. Say what you will change before you change it. Preview first:
   `npx mainfast init --dry-run --json` (add `--checks intact,owners` to pick checks).
2. After the user agrees: `npx mainfast init --json`. Never pass `--force` unless asked: it
   replaces files that differ. The workflows pin each Mainfast action to a release commit SHA;
   keep it unless the user wants `@v0`, which follows every v0 release.
3. `npx mainfast doctor --json` and report `missing` in plain words.
4. Leave committing, pushing and branch protection to the user. `init` does none of them.

Read-only commands: `npx mainfast doctor`, `npx mainfast check` (Intact on this branch's merge
commits) and `npx mainfast audit <rollcall|owners|migrations|evidence>`. Every command takes
`--json`. Exit codes: `0` nothing failed, `1` a finding that fails or something missing, `2` error.

Tokens: only from `GITHUB_TOKEN` or `GH_TOKEN` in the environment, never printed. Never ask the
user to paste a token into the chat. Only `audit rollcall` on a private repository, the full
`audit owners` and `audit evidence --pr <n>` need one.

As tools: `npx -y mainfast mcp` is an MCP server over stdio ([docs/mcp.md](docs/mcp.md)).
Prompts that turn each command into a skill: [prompts/](prompts/).

The hosted GitHub App (app.mainfast.dev) is Mainfast Enterprise, by agreement
([contact](https://mainfast.dev/pricing)). Without Enterprise it posts a neutral "Not checked" that never blocks a
merge. Do not install it for a user to try Mainfast: the Actions do the same checks for free.

## Changing this repository

- npm workspaces: `packages/shared`, the five checks (`intact/`, `migrations/`, `rollcall/`,
  `owners/`, `evidence/`) and `cli/`. Node 20+.
- `npm ci`, then `npm run all` (brand check, typecheck, every test, build) before you finish.
  `npm run lint:actions` runs actionlint on the example workflows.
- Commit the rebuilt `dist/` bundles with any source change; CI fails if they differ.
- Every brand string lives in `brand.json`. After editing it, run `npm run brand:sync`.
- Tests never touch the network: global `fetch` throws unless a test mocks it.
- Keep `prompts/`, `docs/mcp.md` and this file in step with the CLI's flags:
  `test/agents.test.ts` checks every `npx mainfast …` command they show.
- No plan or licence checks in anything that runs on the user's side. Licence: FSL-1.1-ALv2
  ([LICENSE](LICENSE)).
