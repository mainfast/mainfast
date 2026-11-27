# Use Mainfast from your coding agent

Copy-paste prompts for any coding agent (a CLI agent, an IDE assistant, a chat with shell
access). Each one asks the agent to turn a Mainfast command into a reusable skill, command or
script in your own setup. Nothing here needs a plugin, a key or an account: the agent runs the
same `npx mainfast` CLI and GitHub Actions you would.

| Prompt | For |
| --- | --- |
| [cli.md](cli.md) | Install the checks and run `doctor` |
| [intact.md](intact.md) | Check this branch's merge commits before you push |
| [migrations.md](migrations.md) | Check that this branch's migrations won't fork the history |
| [rollcall.md](rollcall.md) | Find required checks that protect nothing |
| [owners.md](owners.md) | Find CODEOWNERS drift |
| [evidence.md](evidence.md) | Check the proof behind an agent-written pull request |

Every command takes `--json` and prints one JSON object with `ok`, `exit_code` and a `report`.
Exit codes: `0` nothing failed (warnings may still be listed), `1` a finding that fails or
something missing, `2` error. The token comes from `GITHUB_TOKEN` or `GH_TOKEN` and is never
printed. `npx mainfast <command> --help` lists every flag.
