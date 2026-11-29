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

On gitlab.com, `npx mainfast init --platform gitlab` writes the includes for you, each pinned to the
commit of a release tag, so a tag that moved later changes nothing:

```yaml
include:
  - component: gitlab.com/mainfast-ci/mainfast/intact@<commit of the release tag> # 0.4.1
    inputs:
      fail_on: error
  - component: gitlab.com/mainfast-ci/mainfast/migrations@<commit of the release tag> # 0.4.1
  - component: gitlab.com/mainfast-ci/mainfast/owners@<commit of the release tag> # 0.4.1
  - component: gitlab.com/mainfast-ci/mainfast/evidence@<commit of the release tag> # 0.4.1
  - component: gitlab.com/mainfast-ci/mainfast/rollcall@<commit of the release tag> # 0.4.1
```

The commit of each release is in the Mainfast repository's `cli/src/pins.json` and README; check it
against this project with `git ls-remote https://gitlab.com/mainfast-ci/mainfast.git refs/tags/0.4.1`.
A version (`@0.4.1`) or `@~latest` also works, but follows the tag. Write `gitlab.com/` and not
`$CI_SERVER_FQDN/`: the variable names whatever GitLab runs the pipeline.

Set `MAINFAST_GITLAB_TOKEN` (project access token, `api` scope, Developer role) as a **protected**
and masked CI/CD variable, so the jobs post a commit status and a note from pushes to the default
branch and from schedules. Merge request pipelines run the branch's own `.gitlab-ci.yml`, so they
must not see a token that can approve or post statuses: from unprotected branches they run without
it, fail on findings and write Code Quality reports. A passing pipeline does not prove these jobs
ran (a merge request can delete the include). Setup, the token roles and how to require Mainfast:
https://github.com/mainfast/mainfast/blob/main/docs/gitlab.md

This project is a mirror of `gitlab/templates/` in the GitHub repository, published at each release.
