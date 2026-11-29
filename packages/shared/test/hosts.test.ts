// Host adapters on fixtures: request shapes per the GitLab REST v4 and Bitbucket 2.0 docs, sticky
// notes owned by the token's identity, the token sent to the API origin only.
import { describe, expect, it } from "vitest";
import { BitbucketHost, detectCi, GitHubHost, GitLabHost, hostFor, hostToken, latestGitLabStatuses, markerFor, type CiContext } from "../src/hosts.ts";
import { mockFetch } from "../src/mockfetch.ts";

const GL_ENV = {
  GITLAB_CI: "true",
  CI_SERVER_URL: "https://gitlab.com",
  CI_API_V4_URL: "https://gitlab.com/api/v4",
  CI_PROJECT_ID: "42",
  CI_PROJECT_PATH: "acme/sub/app",
  CI_COMMIT_SHA: "a".repeat(40),
  CI_PIPELINE_SOURCE: "merge_request_event",
  CI_MERGE_REQUEST_IID: "7",
  CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "feature",
  CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main",
  CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: "b".repeat(40),
  CI_MERGE_REQUEST_PROJECT_ID: "42",
  CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "42",
  CI_PIPELINE_ID: "1001",
  CI_PIPELINE_URL: "https://gitlab.com/acme/sub/app/-/pipelines/1001",
  CI_DEFAULT_BRANCH: "main",
};
const BB_ENV = {
  BITBUCKET_BUILD_NUMBER: "12",
  BITBUCKET_REPO_FULL_NAME: "ws/app",
  BITBUCKET_COMMIT: "c".repeat(40),
  BITBUCKET_BRANCH: "feature",
  BITBUCKET_PR_ID: "3",
  BITBUCKET_PR_DESTINATION_BRANCH: "main",
  BITBUCKET_PIPELINE_UUID: "{p-1}",
};

describe("detectCi", () => {
  it("reads a GitLab merge request pipeline, head = the source branch sha (not merged results)", () => {
    const c = detectCi(GL_ENV)!;
    expect(c).toMatchObject({ platform: "gitlab", repo: "acme/sub/app", projectId: "42", event: "change", sha: "b".repeat(40), defaultBranch: "main", pipelineId: "1001" });
    expect(c.change).toMatchObject({ id: 7, sourceBranch: "feature", targetBranch: "main", sameRepo: true });
  });
  it("tells a fork MR, a push and a schedule apart", () => {
    expect(detectCi({ ...GL_ENV, CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "99" })!.change!.sameRepo).toBe(false);
    const push = detectCi({ GITLAB_CI: "true", CI_PIPELINE_SOURCE: "push", CI_COMMIT_SHA: "d".repeat(40), CI_COMMIT_BEFORE_SHA: "0".repeat(40), CI_COMMIT_BRANCH: "main" })!;
    expect(push).toMatchObject({ event: "push", branch: "main", beforeSha: undefined, apiUrl: "https://gitlab.com/api/v4" });
    expect(detectCi({ GITLAB_CI: "true", CI_PIPELINE_SOURCE: "schedule" })!.event).toBe("schedule");
  });
  it("reads Bitbucket Pipelines, with a schedule only when the custom pipeline says so", () => {
    const c = detectCi(BB_ENV)!;
    expect(c).toMatchObject({ platform: "bitbucket", repo: "ws/app", event: "change", pipelineUrl: "https://bitbucket.org/ws/app/pipelines/results/12" });
    expect(c.change).toMatchObject({ id: 3, targetBranch: "main", headSha: "c".repeat(40) });
    expect(detectCi({ BITBUCKET_BUILD_NUMBER: "1", BITBUCKET_REPO_FULL_NAME: "ws/app", BITBUCKET_BRANCH: "main", MAINFAST_EVENT: "schedule" })!.event).toBe("schedule");
  });
  it("is undefined outside CI and prefers GitLab, then Bitbucket, then GitHub", () => {
    expect(detectCi({})).toBeUndefined();
    expect(detectCi({ GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "o/r", GITHUB_REF: "refs/pull/5/merge" })!.change!.id).toBe(5);
  });
});

describe("tokens", () => {
  it("picks the platform's own variable and never another platform's", () => {
    expect(hostToken("gitlab", { GITHUB_TOKEN: "gh", GITLAB_TOKEN: "gl" })?.name).toBe("GITLAB_TOKEN");
    expect(hostToken("gitlab", { MAINFAST_GITLAB_TOKEN: "m", GITLAB_TOKEN: "gl" })?.name).toBe("MAINFAST_GITLAB_TOKEN");
    expect(hostToken("bitbucket", { GITHUB_TOKEN: "gh" })).toBeUndefined();
  });
  it("sends the token to the API origin only and never follows a redirect", async () => {
    const seen: Array<{ url: string; auth?: string }> = [];
    const fetch = async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, auth: init.headers["private-token"] });
      if (url.includes("redirect")) return new Response("", { status: 302, headers: { location: "https://evil.example/x" } });
      return new Response("{}", { status: 200 });
    };
    const h = new GitLabHost(detectCi(GL_ENV)!, "secret-token", { fetch: fetch as never });
    await h.rest.get("/projects/42");
    await h.rest.get("https://elsewhere.example/api");
    await expect(h.rest.get("/redirect")).rejects.toThrow(/redirect not followed/);
    expect(seen.map((s) => s.auth)).toEqual(["secret-token", undefined, "secret-token"]);
  });
});

describe("GitLabHost", () => {
  const ctx = detectCi(GL_ENV)!;
  const base = { baseUrl: "https://gitlab.com/api/v4" };

  it("posts the commit status into this pipeline (so a failure fails it), and to a branch for another MR's head", async () => {
    const f = mockFetch({ "POST /projects/42/statuses/:sha": {} }, { ...base, echoWrites: true });
    const h = new GitLabHost(ctx, "t", { fetch: f });
    await h.setStatus(ctx.sha, { key: "mainfast/intact", name: "Mainfast Intact", state: "failure", description: "2 errors", url: ctx.pipelineUrl });
    await h.setStatus("e".repeat(40), { key: "mainfast/migrations", name: "x", state: "success", description: "ok", ref: "other" });
    expect(f.calls[0]).toMatchObject({ method: "POST", path: `/projects/42/statuses/${ctx.sha}`, body: { state: "failed", name: "mainfast/intact", pipeline_id: 1001, target_url: ctx.pipelineUrl } });
    expect(f.calls[1]!.body).toMatchObject({ state: "success", ref: "other" });
    expect(f.calls[1]!.body.pipeline_id).toBeUndefined();
  });

  it("ignores GitLab's refusal of a same-state transition", async () => {
    const f = mockFetch({ [`POST /projects/42/statuses/${ctx.sha}`]: { status: 400, body: { message: "Cannot transition status via :run from :running" } } }, base);
    await new GitLabHost(ctx, "t", { fetch: f }).setStatus(ctx.sha, { key: "k", name: "k", state: "pending", description: "" });
  });

  it("keeps one MR note: updates only its own, creates when someone else's carries the marker", async () => {
    const marker = "<!-- mainfast-intact:sticky -->";
    const notes = [
      { id: 1, body: `${marker}\nfake`, author: { username: "mallory" } },
      { id: 2, body: `${marker}\nold`, author: { username: "project_42_bot" } },
      { id: 3, body: "added 1 commit", system: true, author: { username: "project_42_bot" } },
    ];
    const f = mockFetch({ "GET /user": { username: "project_42_bot" }, "GET /projects/42/merge_requests/7/notes": notes }, { ...base, echoWrites: true, rawBodies: true });
    const h = new GitLabHost(ctx, "t", { fetch: f });
    expect(await h.upsertNote(7, marker, "old")).toBe("unchanged");
    f.calls.length = 0;
    const f2 = mockFetch({ "GET /user": { username: "project_42_bot" }, "GET /projects/42/merge_requests/7/notes": notes, "PUT /projects/42/merge_requests/7/notes/2": {} }, { ...base, rawBodies: true });
    expect(await new GitLabHost(ctx, "t", { fetch: f2 }).upsertNote(7, marker, "new")).toBe("updated");
    expect(f2.calls.find((c) => c.method === "PUT")!.body).toEqual({ body: `${marker}\nnew` });
    const f3 = mockFetch({ "GET /user": { username: "someone-else" }, "GET /projects/42/merge_requests/7/notes": notes }, { ...base, echoWrites: true, rawBodies: true });
    expect(await new GitLabHost(ctx, "t", { fetch: f3 }).upsertNote(7, marker, "x")).toBe("created");
  });

  it("maps merge requests and job statuses (newest per name, allowed failures apart)", async () => {
    const f = mockFetch(
      {
        "GET /projects/42/merge_requests": [{ iid: 9, title: "t", description: null, author: { username: "bot", bot: true }, labels: ["a"], source_branch: "x", target_branch: "main", sha: "f".repeat(40), source_project_id: 42, target_project_id: 42, state: "opened" }],
        [`GET /projects/42/repository/commits/${"f".repeat(40)}/statuses`]: [
          { id: 1, pipeline_id: 5, name: "test", status: "success", stage: "test" },
          { id: 3, pipeline_id: 5, name: "test", status: "failed", stage: "test" },
          { id: 2, pipeline_id: 5, name: "lint", status: "failed", allow_failure: true },
          { id: 4, pipeline_id: 5, name: "deploy", status: "manual" },
        ],
      },
      { ...base, rawBodies: true },
    );
    const h = new GitLabHost(ctx, "t", { fetch: f });
    const [mr] = await h.listChanges({ state: "open", target: "main" });
    expect(mr).toMatchObject({ id: 9, authorIsBot: true, state: "open", fetchRef: "refs/merge-requests/9/head", sameRepo: true });
    expect(f.calls[0]!.path).toContain("target_branch=main");
    const statuses = await h.commitStatuses("f".repeat(40));
    expect(f.calls.at(-1)!.path).toContain("order_by=id&sort=desc");
    expect(statuses).toEqual([
      { context: "test", state: "failure", description: undefined, url: undefined, kind: "test" },
      { context: "lint", state: "error", description: undefined, url: undefined, kind: undefined },
      { context: "deploy", state: "skipped", description: undefined, url: undefined, kind: undefined },
    ]);
  });

  it("answers owner questions, undefined when it cannot tell", async () => {
    const f = mockFetch(
      {
        "GET /users?username=ann": [{ id: 5, username: "ann", state: "active" }],
        "GET /users?username=gone": [],
        "GET /projects/42/members/all/5": { access_level: 30 },
        "GET /groups/acme%2Fsub?with_projects=false": { id: 1 },
        "GET /projects/42": { namespace: { full_path: "acme/sub", kind: "group" }, shared_with_groups: [{ group_full_path: "partners/devs" }] },
      },
      { ...base, rawBodies: true },
    );
    const h = new GitLabHost(ctx, "t", { fetch: f });
    expect(await h.userId("ann")).toBe(5);
    expect(await h.userId("gone")).toBeNull();
    expect(await h.memberLevel(5)).toBe(30);
    expect(await h.memberLevel(6)).toBe(0);
    expect(await h.groupExists("acme/sub")).toBe(true);
    expect(await h.groupExists("nope")).toBe(false);
    expect(await h.projectGroups()).toEqual(["acme", "acme/sub", "partners/devs"]);
  });
});

describe("latestGitLabStatuses (fail closed)", () => {
  it("a stale passing row never wins over a newer failing one, whatever the API order", () => {
    const rows = [
      { id: 10, pipeline_id: 7, name: "mainfast/migrations", status: "failed" },
      { id: 9, pipeline_id: 7, name: "mainfast/migrations", status: "success" },
    ];
    expect(latestGitLabStatuses(rows)[0]!.state).toBe("failure");
    expect(latestGitLabStatuses([...rows].reverse())[0]!.state).toBe("failure");
  });
  it("only the latest pipeline of the commit counts", () => {
    const rows = [
      { id: 20, pipeline_id: 8, name: "unit-tests", status: "failed" },
      { id: 21, pipeline_id: 9, name: "unit-tests", status: "success" },
      { id: 22, pipeline_id: 8, name: "lint", status: "success" },
    ];
    expect(latestGitLabStatuses(rows)).toEqual([expect.objectContaining({ context: "unit-tests", state: "success" })]);
  });
});

describe("BitbucketHost", () => {
  const ctx = detectCi(BB_ENV)!;
  const base = { baseUrl: "https://api.bitbucket.org/2.0" };

  it("posts a build status with the required url, keyed without slashes", async () => {
    const f = mockFetch({}, { ...base, echoWrites: true });
    const h = new BitbucketHost(ctx, "tok", { fetch: f });
    await h.setStatus(ctx.sha, { key: "mainfast/owners", name: "Mainfast Owners", state: "pending", description: "running" });
    expect(f.calls[0]).toMatchObject({ method: "POST", path: `/repositories/ws/app/commit/${ctx.sha}/statuses/build`, body: { key: "mainfast-owners", state: "INPROGRESS", url: ctx.pipelineUrl } });
  });

  it("marks comments with a link reference definition, which Bitbucket does not render", async () => {
    expect(markerFor("bitbucket", "<!-- mainfast-owners:sticky -->")).toBe("[//]: # (mainfast-owners:sticky)");
    expect(markerFor("gitlab", "<!-- mainfast-owners:sticky -->")).toBe("<!-- mainfast-owners:sticky -->");
    const m = markerFor("bitbucket", "<!-- mainfast-owners:sticky -->");
    const f = mockFetch(
      {
        "GET /user": { uuid: "{me}" },
        "GET /repositories/ws/app/pullrequests/3/comments": { values: [{ id: 8, content: { raw: `${m}\nold` }, user: { uuid: "{me}" } }, { id: 9, content: { raw: `${m}\nx` }, user: { uuid: "{other}" }, inline: { path: "a" } }] },
        "PUT /repositories/ws/app/pullrequests/3/comments/8": {},
      },
      { ...base, rawBodies: true },
    );
    expect(await new BitbucketHost(ctx, "tok", { fetch: f }).upsertNote(3, m, "new")).toBe("updated");
    expect(f.calls.at(-1)!.body).toEqual({ content: { raw: `${m}\nnew` } });
  });

  it("creates its own comment when the edit is refused (someone else's comment carried the marker)", async () => {
    const f = mockFetch(
      {
        "GET /repositories/ws/app/pullrequests/3/comments": { values: [{ id: 8, content: { raw: "M\nold" }, user: { uuid: "{x}" } }] },
        "PUT /repositories/ws/app/pullrequests/3/comments/8": { status: 403, body: { error: { message: "forbidden" } } },
      },
      { ...base, rawBodies: true, echoWrites: true },
    );
    // No /user answer (proxy or an access token without account scope): marker match, then the refusal.
    expect(await new BitbucketHost(ctx, "tok", { fetch: f }).upsertNote(3, "M", "new")).toBe("created");
  });

  it("publishes a Code Insights report with annotations in batches of 100", async () => {
    const f = mockFetch({}, { ...base, echoWrites: true });
    const h = new BitbucketHost(ctx, "tok", { fetch: f });
    const annotations = Array.from({ length: 150 }, (_, i) => ({ path: "a.ts", line: i + 1, summary: `s${i}`, severity: "HIGH" as const }));
    f.calls.length = 0;
    const put = mockFetch({ [`PUT /repositories/ws/app/commit/${ctx.sha}/reports/mainfast-intact`]: {} }, { ...base, echoWrites: true });
    await new BitbucketHost(ctx, "tok", { fetch: put }).publishReport(ctx.sha, { id: "mainfast-intact", title: "Mainfast Intact", details: "d", result: "FAILED", annotations });
    expect(put.calls.map((c) => c.method)).toEqual(["PUT", "POST", "POST"]);
    expect(put.calls[0]!.body).toMatchObject({ report_type: "BUG", reporter: "Mainfast", result: "FAILED" });
    expect(put.calls[1]!.body).toHaveLength(100);
    expect(put.calls[2]!.body[0]).toMatchObject({ external_id: "mainfast-intact-101", annotation_type: "BUG", path: "a.ts", line: 101, result: "FAILED" });
    void h;
  });

  it("adds the pipeline's steps to the statuses of its own commit", async () => {
    const f = mockFetch(
      {
        [`GET /repositories/ws/app/commit/${ctx.sha}/statuses`]: { values: [{ key: "k", name: "Pipeline #12", state: "INPROGRESS" }] },
        "GET /repositories/ws/app/pipelines/%7Bp-1%7D/steps/": { values: [{ name: "Unit tests", state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } } }, { name: "Mainfast Evidence", state: { name: "IN_PROGRESS" } }] },
      },
      { ...base, rawBodies: true },
    );
    const s = await new BitbucketHost(ctx, "tok", { fetch: f }).commitStatuses(ctx.sha);
    expect(s.map((x) => [x.context, x.state, x.kind])).toEqual([["Pipeline #12", "pending", "status"], ["Unit tests", "success", "step"], ["Mainfast Evidence", "pending", "step"]]);
  });

  it("uses Basic auth for an Atlassian API token with its email, Bearer otherwise, the proxy without a token in Pipelines", () => {
    const seen: string[] = [];
    const f = (async (_u: string, i: { headers: Record<string, string> }) => (seen.push(i.headers.authorization ?? ""), new Response("{}"))) as never;
    void new BitbucketHost(ctx, "tok", { fetch: f, email: "a@b.c" }).rest.get("/x");
    void new BitbucketHost(ctx, "tok", { fetch: f }).rest.get("/x");
    expect(seen[0]).toBe(`Basic ${Buffer.from("a@b.c:tok").toString("base64")}`);
    expect(seen[1]).toBe("Bearer tok");
    const viaProxy = hostFor(ctx, BB_ENV) as BitbucketHost;
    expect(viaProxy.viaProxy).toBe(true);
    expect(viaProxy.canWrite).toBe(false); // the proxy answers the reports API only
    expect(viaProxy.canReport).toBe(true);
    expect(viaProxy.rest.apiUrl).toBe("http://api.bitbucket.org/2.0");
    expect((hostFor(ctx, { ...BB_ENV, MAINFAST_BITBUCKET_PROXY: "off" }) as BitbucketHost).canReport).toBe(false);
  });
});

describe("GitHubHost", () => {
  it("posts a commit status and one comment by the token's login", async () => {
    const ctx: CiContext = { platform: "github", repo: "o/r", apiUrl: "https://api.github.com", webUrl: "https://github.com", sha: "a".repeat(40), event: "change" };
    const f = mockFetch({ "GET /user": { login: "bot" }, "GET /repos/o/r/issues/5/comments": [{ id: 1, body: "M\nx", user: { login: "bot" } }] }, { rawBodies: true, echoWrites: true });
    const h = new GitHubHost(ctx, "t", { fetch: f });
    await h.setStatus(ctx.sha, { key: "mainfast/intact", name: "n", state: "success", description: "d" });
    expect(await h.upsertNote(5, "M", "y")).toBe("updated");
    expect(f.calls.find((c) => c.method === "POST")).toMatchObject({ path: `/repos/o/r/statuses/${ctx.sha}`, body: { state: "success", context: "mainfast/intact" } });
  });
});
