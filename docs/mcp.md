# The Mainfast MCP server

`npx mainfast mcp` serves the CLI's four commands as MCP tools over stdio. It needs no key, no
account and no network service of ours: it runs on your machine, like the CLI.

| Tool | What it does |
| --- | --- |
| `init` | **Writes files**: each chosen check's workflow under `.github/workflows/` and a starter `.mainfast.yml`. `dry_run: true` shows the changes without writing. Never replaces a different file unless `force: true`. Never commits, pushes or changes branch protection. |
| `doctor` | Reads only. What is installed, whether the config parses, whether a token is set (never its value), what is missing. |
| `check` | Reads only. Runs Intact on the merge commits in this branch. |
| `audit` | Reads only, posts nothing. Runs `rollcall`, `owners`, `migrations` or `evidence` once. |

Each tool returns the same JSON as the CLI's `--json`. A tool works only inside the directory the
server started in and the roots your client declares.

## Add it to your coding agent

Start the agent from the repository you want to check.

**Claude Code**

```bash
claude mcp add mainfast -- npx -y mainfast mcp
```

Add `--scope project` to share it with your team through `.mcp.json` in the repository.

**Cursor**: `.cursor/mcp.json` in the repository (or `~/.cursor/mcp.json` for every project).
**Claude Desktop, Windsurf and most other clients** use the same shape in their MCP config file:

```json
{
  "mcpServers": {
    "mainfast": { "command": "npx", "args": ["-y", "mainfast", "mcp"] }
  }
}
```

**VS Code** (`.vscode/mcp.json`):

```json
{
  "servers": {
    "mainfast": { "type": "stdio", "command": "npx", "args": ["-y", "mainfast", "mcp"] }
  }
}
```

**OpenAI Codex CLI** (`~/.codex/config.toml`):

```toml
[mcp_servers.mainfast]
command = "npx"
args = ["-y", "mainfast", "mcp"]
```

**Any other client**: a stdio server, command `npx`, arguments `-y mainfast mcp`. Node 20 or
later and git must be on the `PATH`.

## Tokens

`init`, `doctor`, `check` and the `migrations` and `evidence` audits of a local branch need no
token. `audit rollcall` on a private repository, the full `audit owners` and `audit evidence` with
a `pr` read the GitHub API: the server takes `GITHUB_TOKEN` or `GH_TOKEN` from the environment it
starts in and never prints it. Set it in your shell before you start the agent. Never paste a
token into the chat.

The workflows `init` writes pin each Mainfast action to a release commit; an agent keeps that pin
unless the user asks for `@v0`, which follows a tag that can be moved. On GitLab and Bitbucket,
`init` lists the pipeline tokens to create: on GitLab `MAINFAST_GITLAB_TOKEN` is a protected
variable (merge request pipelines run the branch's own code, so they run without it), and on
Bitbucket `MAINFAST_BITBUCKET_TOKEN` gets read scopes only, never one that can approve
([GitLab](gitlab.md#the-tokens), [Bitbucket](bitbucket.md#the-tokens)).

## Try it

```bash
npx -y mainfast mcp < /dev/null   # starts, then exits when stdin closes
```

Then ask your agent: "Use the mainfast doctor tool on this repository and tell me what is
missing."
