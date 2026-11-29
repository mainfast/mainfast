// `mainfast ci` end to end, in process: real git repositories with a bare `origin`, the GitLab or
// Bitbucket environment of a pipeline, and the host API on fixtures. Nothing touches the network.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { mockFetch } from "@mainfast/shared/mockfetch";
import { runCi } from "../src/ci.ts";

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function write(dir: string, files: Record<string, string>): void {
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), t);
  }
}
function commit(dir: string, files: Record<string, string>, msg: string): string {
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", msg);
  return git(dir, "rev-parse", "HEAD");
}

/** A work tree whose origin is a bare repository, `main` pushed there. */
function setup(base: Record<string, string>): { work: string; origin: string } {
  const top = mkdtempSync(join(tmpdir(), "mainfast-ci-"));
  made.push(top);
  const origin = join(top, "origin.git");
  const work = join(top, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  git(work, "remote", "add", "origin", origin);
  commit(work, base, "base");
  git(work, "push", "-q", "origin", "main");
  return { work, origin };
}

const alembic = (rev: string, down: string | null) => `revision = '${rev}'\ndown_revision = ${down ? `'${down}'` : "None"}\n`;

const GL = (o: Record<string, string>) => ({
  GITLAB_CI: "true",
  CI_SERVER_URL: "https://gitlab.com",
  CI_API_V4_URL: "https://gitlab.com/api/v4",
  CI_PROJECT_ID: "42",
  CI_PROJECT_PATH: "acme/app",
  CI_DEFAULT_BRANCH: "main",
  CI_PIPELINE_ID: "1001",
  CI_PIPELINE_URL: "https://gitlab.com/acme/app/-/pipelines/1001",
  ...o,
});
const glMr = (head: string, branch = "feature") =>
  GL({ CI_PIPELINE_SOURCE: "merge_request_event", CI_COMMIT_SHA: head, CI_MERGE_REQUEST_IID: "7", CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: branch, CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main", CI_MERGE_REQUEST_PROJECT_ID: "42", CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "42", CI_MERGE_REQUEST_TITLE: "Add things" });

describe("mainfast ci intact on a GitLab merge request", () => {
  /** feature merged main with -s ours: main's change is dropped. */
  function dropped() {
    const r = setup({ "app.txt": "one\ntwo\nthree\n" });
    git(r.work, "checkout", "-qb", "feature");
    commit(r.work, { "other.txt": "x\n" }, "feature");
    git(r.work, "checkout", "-q", "main");
    commit(r.work, { "app.txt": "one\nTWO ON MAIN\nthree\n" }, "main change");
    git(r.work, "push", "-q", "origin", "main");
    git(r.work, "checkout", "-q", "feature");
    git(r.work, "merge", "-q", "-s", "ours", "--no-edit", "main");
    return { ...r, head: git(r.work, "rev-parse", "HEAD") };
  }

  it("fails on fail-on error, posts the status into the pipeline and one MR note, writes Code Quality", async () => {
    const { work, head } = dropped();
    const f = mockFetch(
      {
        "GET /user": { username: "project_42_bot" },
        "GET /projects/42/merge_requests/7": { iid: 7, title: "Add things", description: "", author: { username: "ann" }, labels: [], source_branch: "feature", target_branch: "main", sha: head, state: "opened" },
        "GET /projects/42/merge_requests/7/notes": [],
      },
      { baseUrl: "https://gitlab.com/api/v4", rawBodies: true, echoWrites: true },
    );
    const r = await runCi({ check: "intact", dir: work, env: { ...glMr(head), MAINFAST_GITLAB_TOKEN: "glpat-test-token" }, failOn: "error", codequality: "cq.json", fetch: f });
    expect(r.exitCode).toBe(1);
    const status = f.calls.find((c) => c.path === `/projects/42/statuses/${head}`)!;
    expect(status.body).toMatchObject({ state: "failed", name: "mainfast/intact", pipeline_id: 1001 });
    const note = f.calls.find((c) => c.method === "POST" && c.path.endsWith("/notes"))!;
    expect(note.body.body).toMatch(/^<!-- mainfast-intact:sticky -->\n## Mainfast Intact/);
    const cq = JSON.parse(readFileSync(join(work, "cq.json"), "utf8"));
    expect(cq[0]).toMatchObject({ check_name: "mainfast-intact", severity: "major", location: { path: "app.txt" } });
    expect(r.json.posted).toContain(`status mainfast/intact: failure on ${head.slice(0, 7)}`);
  });

  it("without a token: nothing posted, the exit code and the report still stand, report-only by default", async () => {
    const { work, head } = dropped();
    const r = await runCi({ check: "intact", dir: work, env: glMr(head), codequality: "cq.json", fetch: mockFetch({}) });
    expect(r.exitCode).toBe(0);
    expect(String(r.json.posted)).toContain("no token");
    expect(JSON.parse(readFileSync(join(work, "cq.json"), "utf8")).length).toBeGreaterThan(0);
    expect(r.text).toContain("Report-only");
  });
});

describe("mainfast ci migrations", () => {
  const V = "alembic/versions";
  it("GitLab push to main: re-checks open MRs, a stale one gets a failed status on its branch and a note", async () => {
    const { work } = setup({ "alembic/env.py": "#", [`${V}/a1.py`]: alembic("a1", null) });
    git(work, "checkout", "-qb", "feature");
    const mrHead = commit(work, { [`${V}/b2.py`]: alembic("b2", "a1") }, "branch migration");
    git(work, "push", "-q", "origin", `${mrHead}:refs/merge-requests/9/head`);
    git(work, "checkout", "-q", "main");
    const before = git(work, "rev-parse", "HEAD");
    const mainHead = commit(work, { [`${V}/m2.py`]: alembic("m2", "a1") }, "main migration");
    git(work, "push", "-q", "origin", "main");
    const f = mockFetch(
      {
        "GET /projects/42/merge_requests": [{ iid: 9, title: "b", source_branch: "feature", target_branch: "main", sha: mrHead, state: "opened", source_project_id: 42, target_project_id: 42 }],
        "GET /projects/42/merge_requests/9/notes": [],
      },
      { baseUrl: "https://gitlab.com/api/v4", rawBodies: true, echoWrites: true },
    );
    const r = await runCi({ check: "migrations", dir: work, env: { ...GL({ CI_PIPELINE_SOURCE: "push", CI_COMMIT_SHA: mainHead, CI_COMMIT_BEFORE_SHA: before, CI_COMMIT_BRANCH: "main" }), MAINFAST_GITLAB_TOKEN: "glpat-test-token" }, fetch: f });
    expect(r.exitCode).toBe(0); // the push job stays green; the stale MR is blocked by its own status
    const st = f.calls.find((c) => c.path === `/projects/42/statuses/${mrHead}`)!;
    expect(st.body).toMatchObject({ state: "failed", name: "mainfast/migrations", ref: "refs/merge-requests/9/head" });
    expect(st.body.pipeline_id).toBeUndefined();
    expect(f.calls.find((c) => c.method === "POST" && c.path === "/projects/42/merge_requests/9/notes")!.body.body).toContain("moved to");
  });

  /** Two open MRs (9 and 10, both stale) and a push of a main migration. */
  function twoMrs() {
    const { work, origin } = setup({ "alembic/env.py": "#", [`${V}/a1.py`]: alembic("a1", null) });
    git(work, "checkout", "-qb", "feature");
    const head9 = commit(work, { [`${V}/b2.py`]: alembic("b2", "a1") }, "branch migration");
    git(work, "push", "-q", "origin", `${head9}:refs/merge-requests/9/head`);
    const head10 = commit(work, { [`${V}/b3.py`]: alembic("b3", "a1") }, "another branch migration");
    git(work, "push", "-q", "origin", `${head10}:refs/merge-requests/10/head`);
    git(work, "checkout", "-q", "main");
    const before = git(work, "rev-parse", "HEAD");
    const mainHead = commit(work, { [`${V}/m2.py`]: alembic("m2", "a1") }, "main migration");
    git(work, "push", "-q", "origin", "main");
    const mr = (iid: number, sha: string) => ({ iid, title: "b", source_branch: `f${iid}`, target_branch: "main", sha, state: "opened", source_project_id: 42, target_project_id: 42 });
    const env = { ...GL({ CI_PIPELINE_SOURCE: "push", CI_COMMIT_SHA: mainHead, CI_COMMIT_BEFORE_SHA: before, CI_COMMIT_BRANCH: "main" }), MAINFAST_GITLAB_TOKEN: "glpat-test-token" };
    return { work, origin, head9, head10, env, mrs: [mr(9, head9), mr(10, head10)] };
  }

  it("GitLab re-check: main moving while statuses are posted stops every later status", async () => {
    const { work, head9, head10, env, mrs } = twoMrs();
    const f = mockFetch(
      {
        "GET /projects/42/merge_requests": mrs,
        "GET /projects/42/merge_requests/9/notes": [],
        "GET /projects/42/merge_requests/10/notes": [],
        // the first status lands, then another merge moves main
        [`POST /projects/42/statuses/${head9}`]: () => {
          commit(work, { "later.txt": "x\n" }, "another merge");
          git(work, "push", "-q", "origin", "main");
          return { status: 201, body: {} };
        },
      },
      { baseUrl: "https://gitlab.com/api/v4", rawBodies: true, echoWrites: true },
    );
    const r = await runCi({ check: "migrations", dir: work, env, fetch: f });
    expect(f.calls.filter((c) => c.path.includes("/statuses/")).map((c) => c.path)).toEqual([`/projects/42/statuses/${head9}`]);
    expect(f.calls.some((c) => c.path.includes(head10) || c.path.includes("/merge_requests/10/"))).toBe(false);
    expect(String(r.json.posted)).toMatch(/main moved to [0-9a-f]{7} during this re-check: nothing is posted/);
  });

  it("GitLab re-check: an unreadable main tip counts as moved, nothing is posted", async () => {
    const { work, env, mrs } = twoMrs();
    const f = mockFetch(
      {
        // after the listing, origin cannot be reached
        "GET /projects/42/merge_requests": () => {
          git(work, "remote", "set-url", "origin", `${work}-gone`);
          return { body: mrs };
        },
      },
      { baseUrl: "https://gitlab.com/api/v4", rawBodies: true, echoWrites: true },
    );
    const r = await runCi({ check: "migrations", dir: work, env, fetch: f });
    expect(f.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(JSON.stringify(r.json)).toContain("could not read main's tip on origin during this re-check: nothing is posted");
  });

  it("Bitbucket pull request: fails the step, posts a build status, a comment with an invisible marker and a report", async () => {
    const { work } = setup({ "alembic/env.py": "#", [`${V}/a1.py`]: alembic("a1", null) });
    git(work, "checkout", "-qb", "feature");
    const head = commit(work, { [`${V}/b2.py`]: alembic("b2", "a1") }, "branch migration");
    git(work, "checkout", "-q", "main");
    commit(work, { [`${V}/m2.py`]: alembic("m2", "a1") }, "main migration");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "feature");
    const f = mockFetch(
      {
        "GET /repositories/ws/app": { mainbranch: { name: "main" } },
        "GET /repositories/ws/app/pullrequests/3": { id: 3, title: "t", source: { branch: { name: "feature" }, commit: { hash: head.slice(0, 12) } }, destination: { branch: { name: "main" } }, state: "OPEN" },
        "GET /repositories/ws/app/pullrequests/3/comments": { values: [] },
      },
      { baseUrl: "https://api.bitbucket.org/2.0", rawBodies: true, echoWrites: true },
    );
    const env = { BITBUCKET_BUILD_NUMBER: "5", BITBUCKET_REPO_FULL_NAME: "ws/app", BITBUCKET_COMMIT: head, BITBUCKET_BRANCH: "feature", BITBUCKET_PR_ID: "3", BITBUCKET_PR_DESTINATION_BRANCH: "main", MAINFAST_BITBUCKET_TOKEN: "bb-test-token" };
    const r = await runCi({ check: "migrations", dir: work, env, fetch: f });
    expect(r.exitCode).toBe(1);
    expect(f.calls.find((c) => c.path.endsWith("/statuses/build"))!.body).toMatchObject({ key: "mainfast-migrations", state: "FAILED", url: "https://bitbucket.org/ws/app/pipelines/results/5" });
    expect(f.calls.find((c) => c.method === "POST" && c.path.endsWith("/comments"))!.body.content.raw).toMatch(/^\[\/\/\]: # \(mainfast-migrations:sticky\)\n/);
    expect(f.calls.find((c) => c.method === "PUT" && c.path.includes("/reports/mainfast-migrations"))!.body).toMatchObject({ result: "FAILED" });
  });
});

describe("mainfast ci on Bitbucket without a token", () => {
  it("posts only the Code Insights report through the Pipelines proxy, and fails the step", async () => {
    const V = "alembic/versions";
    const { work } = setup({ "alembic/env.py": "#", [`${V}/a1.py`]: alembic("a1", null) });
    git(work, "checkout", "-qb", "feature");
    const head = commit(work, { [`${V}/b2.py`]: alembic("b2", "a1") }, "branch");
    git(work, "checkout", "-q", "main");
    commit(work, { [`${V}/m2.py`]: alembic("m2", "a1") }, "main");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "feature");
    const f = mockFetch({ [`PUT /repositories/ws/app/commit/${head}/reports/mainfast-migrations`]: {} }, { baseUrl: "http://api.bitbucket.org/2.0", echoWrites: true });
    const env = { BITBUCKET_BUILD_NUMBER: "7", BITBUCKET_REPO_FULL_NAME: "ws/app", BITBUCKET_COMMIT: head, BITBUCKET_BRANCH: "feature", BITBUCKET_PR_ID: "3", BITBUCKET_PR_DESTINATION_BRANCH: "main" };
    const r = await runCi({ check: "migrations", dir: work, env, fetch: f });
    expect(r.exitCode).toBe(1);
    expect(f.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`)).toEqual([`PUT /repositories/ws/app/commit/${head}/reports/mainfast-migrations`, `POST /repositories/ws/app/commit/${head}/reports/mainfast-migrations/annotations`]);
    expect(String(r.json.posted)).toContain("Code Insights report mainfast-migrations with 1 annotation");
    expect(String(r.json.posted)).toContain("only the Code Insights report was posted");
  });
});

describe("mainfast ci owners", () => {
  it("GitLab MR: judges changed files with the target branch's sectioned CODEOWNERS and checks owners", async () => {
    const { work } = setup({ CODEOWNERS: "[Docs]\n/docs/ @ann\n[Code] @acme\n/src/\n", "docs/a.md": "a\n", "src/a.ts": "a\n" });
    git(work, "checkout", "-qb", "feature");
    const head = commit(work, { "docs/b.md": "b\n", "tools/x.sh": "x\n" }, "change");
    const f = mockFetch(
      {
        "GET /projects/42/merge_requests/7": { iid: 7, title: "t", source_branch: "feature", target_branch: "main", sha: head, state: "opened" },
        "GET /projects/42/merge_requests/7/notes": [],
        "GET /users?username=ann": [{ id: 1, username: "ann", state: "active" }],
        "GET /projects/42/members/all/1": { access_level: 40 },
      },
      { baseUrl: "https://gitlab.com/api/v4", rawBodies: true, echoWrites: true },
    );
    const r = await runCi({ check: "owners", dir: work, env: { ...glMr(head), MAINFAST_GITLAB_TOKEN: "glpat-test-token" }, fetch: f });
    expect(r.exitCode).toBe(1);
    const report = (r.json.results as Array<{ report: { unowned: string[]; owners: Array<{ owner: string; valid: boolean }> } }>)[0]!.report;
    expect(report.unowned).toEqual(["tools/x.sh"]);
    expect(report.owners).toEqual([expect.objectContaining({ owner: "@ann", valid: true })]);
    expect(f.calls.find((c) => c.path === `/projects/42/statuses/${head}`)!.body).toMatchObject({ state: "failed", name: "mainfast/owners" });
  });

  it("Bitbucket schedule: audits .bitbucket/CODEOWNERS and teams.yaml, posts no status", async () => {
    const { work } = setup({ ".bitbucket/CODEOWNERS": "* @teams/devs\n/gone/ @ann\n", ".bitbucket/teams.yaml": "ops:\n  - \"@bob\"\n", "a.txt": "a\n" });
    const sha = git(work, "rev-parse", "HEAD");
    const env = { BITBUCKET_BUILD_NUMBER: "6", BITBUCKET_REPO_FULL_NAME: "ws/app", BITBUCKET_COMMIT: sha, BITBUCKET_BRANCH: "main", MAINFAST_EVENT: "schedule", MAINFAST_BITBUCKET_PROXY: "off" };
    const r = await runCi({ check: "owners", dir: work, env, fetch: mockFetch({}) });
    const report = (r.json.results as Array<{ report: { findings: Array<{ code: string }> } }>)[0]!.report;
    expect(report.findings.map((x) => x.code).sort()).toEqual(["pattern-matches-nothing", "team-not-found"]);
    expect(r.exitCode).toBe(1);
  });
});

describe("mainfast ci evidence", () => {
  it("GitLab: an agent MR that deleted a test, with the test job passing on the head, fails", async () => {
    const { work } = setup({ "src/a.ts": "export const a = 1;\n", "test/a.test.ts": "import { a } from '../src/a';\nit('a', () => expect(a).toBe(1));\n" });
    git(work, "checkout", "-qb", "claude/fix-a");
    git(work, "rm", "-q", "test/a.test.ts");
    const head = commit(work, { "src/a.ts": "export const a = 2;\n" }, "fix a");
    const f = mockFetch(
      {
        "GET /projects/42/merge_requests/7": { iid: 7, title: "Fix a", description: "All tests pass.", author: { username: "ann" }, labels: [], source_branch: "claude/fix-a", target_branch: "main", sha: head, state: "opened" },
        "GET /projects/42/merge_requests/7/notes": [],
        [`GET /projects/42/repository/commits/${head}/statuses`]: [{ name: "unit-tests", status: "success" }, { name: "mainfast-evidence", status: "running" }],
      },
      { baseUrl: "https://gitlab.com/api/v4", rawBodies: true, echoWrites: true },
    );
    const r = await runCi({ check: "evidence", dir: work, env: { ...glMr(head, "claude/fix-a"), CI_JOB_NAME: "mainfast-evidence", MAINFAST_GITLAB_TOKEN: "glpat-test-token" }, fetch: f });
    const report = (r.json.results as Array<{ report: { applies: boolean; checks: { testsState: string }; flags: Array<{ id: string }> } }>)[0]!.report;
    expect(report.applies).toBe(true);
    expect(report.checks.testsState).toBe("passed");
    expect(report.flags.map((x) => x.id)).toContain("tests_deleted");
    expect(r.exitCode).toBe(1);
    expect(f.calls.find((c) => c.method === "POST" && c.path.endsWith("/notes"))!.body.body).toMatch(/^<!-- mainfast-evidence:sticky -->\n### Mainfast Evidence/);
  });
});

describe("mainfast ci refuses", () => {
  it("outside a pipeline, and on the wrong platform", async () => {
    const { work } = setup({ "a.txt": "a\n" });
    await expect(runCi({ check: "intact", dir: work, env: {} })).rejects.toThrow(/runs inside a pipeline/);
    await expect(runCi({ check: "intact", dir: work, env: GL({}), platform: "bitbucket" })).rejects.toThrow(/but this is GitLab/);
    await expect(runCi({ check: "nope", dir: work, env: GL({}) })).rejects.toThrow(/check name/);
  });
});

describe("Rollcall's token stays out of change pipelines", () => {
  it("refuses to run Rollcall in a merge request pipeline", async () => {
    const { work } = setup({ "a.txt": "a\n" });
    const head = git(work, "rev-parse", "HEAD");
    await expect(runCi({ check: "rollcall", dir: work, env: { ...glMr(head), MAINFAST_GITLAB_ROLLCALL_TOKEN: "glpat-rollcall-token" }, fetch: mockFetch({}) })).rejects.toThrow(/never in a merge request pipeline/);
  });

  it("warns when the Rollcall token is visible to a change pipeline, and never uses it there", async () => {
    const { work } = setup({ "a.txt": "a\n" });
    git(work, "checkout", "-qb", "feature");
    const head = commit(work, { "b.txt": "b\n" }, "b");
    const seen: string[] = [];
    const f = (async (url: string, init: { headers: Record<string, string> }) => (seen.push(init.headers["private-token"] ?? ""), new Response("[]", { status: 200 }))) as never;
    const r = await runCi({ check: "intact", dir: work, env: { ...glMr(head), MAINFAST_GITLAB_TOKEN: "glpat-mr-token-xxxx", MAINFAST_GITLAB_ROLLCALL_TOKEN: "glpat-rollcall-token" }, fetch: f });
    expect(String(r.json.log)).toContain("WARNING: MAINFAST_GITLAB_ROLLCALL_TOKEN is visible");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((t) => t === "glpat-mr-token-xxxx")).toBe(true);
  });

  it("a scheduled Rollcall uses its own token", async () => {
    const { work } = setup({ "a.txt": "a\n" });
    const sha = git(work, "rev-parse", "HEAD");
    const seen: string[] = [];
    const f = (async (url: string, init: { headers: Record<string, string> }) => {
      seen.push(init.headers["private-token"] ?? "");
      const path = new URL(url).pathname;
      const body = path === "/api/v4/projects/42" ? { default_branch: "main", only_allow_merge_if_pipeline_succeeds: true } : path.endsWith("/protected_branches/main") ? {} : [];
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never;
    const r = await runCi({ check: "rollcall", dir: work, env: { ...GL({ CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_SHA: sha, CI_COMMIT_BRANCH: "main" }), MAINFAST_GITLAB_TOKEN: "glpat-mr-token-xxxx", MAINFAST_GITLAB_ROLLCALL_TOKEN: "glpat-rollcall-token" }, fetch: f });
    expect(r.json.token).toBe("MAINFAST_GITLAB_ROLLCALL_TOKEN");
    expect(seen.every((t) => t === "glpat-rollcall-token")).toBe(true);
  });
});

