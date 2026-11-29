// Regression tests for the 29 November 2026 security review: H4 (GitLab quick actions in notes we
// post), L12 (mentions in every host's syntax), L13 (bare URLs) and M8 (a neutral check run is not
// a pass).
import { describe, expect, it } from "vitest";
import { detectCi, GitHubHost, GitLabHost } from "../src/hosts.ts";
import { mdCell, mdInline, mdText, noMentions, noQuickActions } from "../src/markdown.ts";
import { mockFetch } from "../src/mockfetch.ts";

const ZW = "​";

describe("mentions", () => {
  it("breaks GitHub, GitLab and Bitbucket mention syntax", () => {
    for (const m of ["@octocat", "@org/team", "@all", "@_name", "@{557058:abcd-ef}", "@here"]) {
      expect(noMentions(m)).toBe(`@${ZW}${m.slice(1)}`);
      expect(mdText(`hi ${m} there`)).toContain(`@${ZW}`);
      expect(mdInline(`hi ${m}`)).toContain(`@${ZW}`);
      expect(mdCell(`hi ${m}`)).toContain(`@${ZW}`);
    }
  });
});

describe("links", () => {
  it("keeps a URL from a pull request visible but not clickable", () => {
    const t = mdText("see https://evil.example/login and www.evil.example");
    expect(t).not.toMatch(/https:\/\//);
    expect(t).not.toMatch(/www\./);
    expect(t).toContain(`https${ZW}:`);
  });
});

describe("GitLab quick actions", () => {
  it("never lets a line of a note start with a slash", () => {
    const md = "## Report\n/approve\n  /merge\n> /label ~x\n`/unchanged`\nok /not-at-start";
    const out = noQuickActions(md);
    for (const line of out.split("\n")) expect(line.replace(/^[ \t>]*/, "").startsWith("/")).toBe(false);
    expect(out).toContain("ok /not-at-start");
  });

  it("neutralises them in every note the GitLab host posts or edits", async () => {
    const env = {
      GITLAB_CI: "true", CI_SERVER_URL: "https://gitlab.com", CI_API_V4_URL: "https://gitlab.com/api/v4", CI_PROJECT_ID: "42",
      CI_PROJECT_PATH: "acme/app", CI_COMMIT_SHA: "a".repeat(40), CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_IID: "7",
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "main", CI_DEFAULT_BRANCH: "main",
    };
    const ctx = detectCi(env)!;
    const base = { baseUrl: "https://gitlab.com/api/v4" };
    const marker = "<!-- mainfast-intact:sticky -->";
    const body = "Findings in `x`\n/approve\n/merge";
    const created = mockFetch({ "GET /user": { username: "bot" }, "GET /projects/42/merge_requests/7/notes": [] }, { ...base, echoWrites: true, rawBodies: true });
    await new GitLabHost(ctx, "t", { fetch: created }).upsertNote(7, marker, body);
    const posted = created.calls.find((c) => c.method === "POST")!.body.body as string;
    expect(posted.split("\n").filter((l) => l.startsWith("/"))).toEqual([]);
    const notes = [{ id: 2, body: `${marker}\nold`, author: { username: "bot" } }];
    const edited = mockFetch({ "GET /user": { username: "bot" }, "GET /projects/42/merge_requests/7/notes": notes, "PUT /projects/42/merge_requests/7/notes/2": {} }, { ...base, rawBodies: true });
    await new GitLabHost(ctx, "t", { fetch: edited }).upsertNote(7, marker, body);
    const put = edited.calls.find((c) => c.method === "PUT")!.body.body as string;
    expect(put.split("\n").filter((l) => l.startsWith("/"))).toEqual([]);
  });
});

describe("check-run conclusions", () => {
  it("does not read a neutral check run as success", async () => {
    const f = mockFetch(
      {
        "GET /repos/acme/app/commits/abc/check-runs": { check_runs: [{ name: "test", status: "completed", conclusion: "neutral" }] },
        "GET /repos/acme/app/commits/abc/status": { statuses: [] },
      },
      { rawBodies: true, baseUrl: "https://api.github.com" },
    );
    const ctx = detectCi({ GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/app", GITHUB_SHA: "abc", GITHUB_API_URL: "https://api.github.com" });
    expect(ctx).toBeDefined();
    const h = new GitHubHost(ctx!, "t", { fetch: f as never });
    const st = await h.commitStatuses("abc");
    expect(st[0]!.state).toBe("skipped");
  });
});
