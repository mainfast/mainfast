# mainfast

Set up and run [Mainfast](https://mainfast.dev), checks that stop merges from silently breaking
main, on GitHub, GitLab and Bitbucket. It works the same for people and for coding agents.

```bash
npx mainfast init      # write the workflows and a starter .mainfast.yml
npx mainfast doctor    # what is installed, what is missing
npx mainfast check     # run Intact on this branch's merge commits, before you push
npx mainfast audit owners  # run one check now: rollcall, owners, migrations or evidence
npx mainfast init --platform gitlab   # or bitbucket: the pipeline config instead of workflows
```

In a GitLab CI job or a Bitbucket Pipelines step, `mainfast ci <check>` runs one check and posts its
result (a status, one note or comment, a Code Quality or Code Insights report). Setup:
[GitLab](https://github.com/mainfast/mainfast/blob/main/docs/gitlab.md),
[Bitbucket](https://github.com/mainfast/mainfast/blob/main/docs/bitbucket.md).

`init` never overwrites a file unless you pass `--force`, and it does not commit, push or change
branch protection. Every command takes `--help` and `--json`. Exit codes: `0` nothing failed
(warnings may still be listed), `1` a finding that fails or something missing, `2` error. The
token comes only from `GITHUB_TOKEN` or `GH_TOKEN` (on GitLab `MAINFAST_GITLAB_TOKEN`, on Bitbucket
`MAINFAST_BITBUCKET_TOKEN`) and is never printed.

## MCP

`mainfast mcp` is an MCP server over stdio, with the tools `init`, `doctor`, `check` and `audit`.
It needs no key. In Claude Code: `claude mcp add mainfast -- npx -y mainfast mcp`. Cursor and most
other clients:

```json
{
  "mcpServers": {
    "mainfast": { "command": "npx", "args": ["-y", "mainfast", "mcp"] }
  }
}
```

VS Code, Codex and tokens: [docs/mcp.md](https://github.com/mainfast/mainfast/blob/main/docs/mcp.md).
Copy-paste prompts for coding agents: [prompts/](https://github.com/mainfast/mainfast/tree/main/prompts).

Free and source available under [FSL-1.1-ALv2](https://github.com/mainfast/mainfast/blob/main/LICENSE), with no key
and no account. Report problems in [GitHub issues](https://github.com/mainfast/mainfast/issues).
