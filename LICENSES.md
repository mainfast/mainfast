# Licenses

Everything in this repository is under the Functional Source License, Version 1.1, with
Apache 2.0 as the Future License (FSL-1.1-ALv2). The full text is the one [LICENSE](LICENSE)
file at the root. Each package carries a one-line `LICENSE` that points to it, so the package
stays licensed when it is published on its own. Each release becomes Apache-2.0 two years after
it is published.

Versions released before 27 November 2026 (v0.1.3 and earlier) were MIT-licensed, and they stay
MIT. From v0.2.0 on the code is under FSL-1.1-ALv2.

| Path | What |
| --- | --- |
| `intact/` | Mainfast Intact (Action, CLI, library) |
| `migrations/` | Mainfast Migrations |
| `rollcall/` | Mainfast Rollcall |
| `owners/` | Mainfast Owners |
| `evidence/` | Mainfast Evidence |
| `packages/shared/` | `@mainfast/shared` (GitHub client, Actions I/O, config loader) |
| `cli/` | `mainfast`, the CLI and MCP server on npm |
| `schema/`, `docs/`, `prompts/`, `scripts/` | Config schema, docs, agent prompts, build and brand scripts |

## No key, no plan check

The Actions and the CLI need no key and check no plan. Enterprise is the hosted GitHub App and
its dashboard, alerts and support, which we run for you; it is not a condition of the licence.
See [README.md](README.md#free-and-open-source-and-enterprise).

## Third-party code

The bundles in `*/dist/` inline these runtime dependencies:

| Package | License |
| --- | --- |
| [`yaml`](https://github.com/eemeli/yaml) | ISC |

Build and test tools (TypeScript, esbuild, Vitest, Ajv, @types/node) are dev-only and are
not shipped. Example workflows reference `actions/checkout` and `actions/download-artifact`
(MIT, GitHub) by pinned commit; they are not vendored.
