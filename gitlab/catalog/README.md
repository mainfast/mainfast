# Mainfast CI/CD components

Five checks that stop merges from silently breaking `main`, as GitLab CI/CD components. Free and
source available under FSL-1.1-ALv2. Source, docs and issues: https://github.com/mainfast/mainfast.

| Component | What it catches |
| --- | --- |
| `intact` | merge commits that silently dropped main's changes or added unrelated ones |
| `migrations` | database migrations that would fork the migration history once merged; re-checks open MRs when main moves |
| `owners` | changed files no CODEOWNERS section owns, mistakes in the MR's CODEOWNERS edit, owners who cannot approve |
| `evidence` | agent-written MRs without proof: tests not run on the head commit, deleted or weakened tests |
| `rollcall` | settings and merges that let a merge skip its checks (scheduled) |

```yaml
include:
  - component: $CI_SERVER_FQDN/mainfast-ci/mainfast/intact@~latest
    inputs:
      fail_on: error
  - component: $CI_SERVER_FQDN/mainfast-ci/mainfast/migrations@~latest
  - component: $CI_SERVER_FQDN/mainfast-ci/mainfast/owners@~latest
  - component: $CI_SERVER_FQDN/mainfast-ci/mainfast/evidence@~latest
  - component: $CI_SERVER_FQDN/mainfast-ci/mainfast/rollcall@~latest
```

`npx mainfast init --platform gitlab` writes these lines pinned to its own version (`@0.4.1`), which
is what we recommend for reproducible pipelines. Set a masked CI/CD variable
`MAINFAST_GITLAB_TOKEN` (project access token, `api` scope, Developer role) so the jobs post a
commit status and one note on the merge request. Setup and what each check needs:
https://github.com/mainfast/mainfast/blob/main/docs/gitlab.md

This project is a mirror of `gitlab/templates/` in the GitHub repository, published at each release.
