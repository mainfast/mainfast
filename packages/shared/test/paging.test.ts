// listChanges with `max: Infinity` (the Migrations re-check) pages to the end of the list, past the
// client's page cap, and fails rather than returning part of a list that never ends.
import { describe, expect, it } from "vitest";
import { BitbucketHost, detectCi, GitHubHost, GitLabHost } from "../src/hosts.ts";
import { mockFetch } from "../src/mockfetch.ts";

const PAGES = 27;
const GL = detectCi({ GITLAB_CI: "true", CI_SERVER_URL: "https://gitlab.com", CI_API_V4_URL: "https://gitlab.com/api/v4", CI_PROJECT_ID: "42", CI_PROJECT_PATH: "acme/app", CI_COMMIT_SHA: "a".repeat(40), CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "main", CI_DEFAULT_BRANCH: "main" })!;
const BB = detectCi({ BITBUCKET_BUILD_NUMBER: "1", BITBUCKET_REPO_FULL_NAME: "ws/app", BITBUCKET_COMMIT: "c".repeat(40), BITBUCKET_BRANCH: "main" })!;
const GH = detectCi({ GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/app", GITHUB_SHA: "abc", GITHUB_API_URL: "https://api.github.com" })!;

const page = (path: string) => Number(new URL(`https://x${path}`).searchParams.get("page") ?? "1");
const glMr = (n: number) => ({ iid: n, title: `mr ${n}`, state: "opened", source_branch: `b${n}`, target_branch: "main", sha: "b".repeat(40), web_url: `https://gitlab.com/acme/app/-/merge_requests/${n}`, author: { username: "dev" } });
const bbPr = (n: number) => ({ id: n, title: `pr ${n}`, state: "OPEN", source: { branch: { name: `b${n}` }, commit: { hash: "b".repeat(12) }, repository: { full_name: "ws/app" } }, destination: { branch: { name: "main" }, repository: { full_name: "ws/app" } }, links: { html: { href: `https://bitbucket.org/ws/app/pull-requests/${n}` } }, author: { display_name: "dev" } });
const ghPr = (n: number) => ({ number: n, title: `pr ${n}`, state: "open", head: { sha: "b".repeat(40), ref: `b${n}`, repo: { full_name: "acme/app" } }, base: { ref: "main", sha: "a".repeat(40), repo: { full_name: "acme/app" } }, html_url: `https://github.com/acme/app/pull/${n}`, user: { login: "dev" } });

function gitlab(pages: number, loop = false) {
  return mockFetch(
    {
      "GET /projects/42/merge_requests": ({ path }: { path: string }) => {
        const p = page(path);
        const next = loop ? 1 : p + 1;
        return { body: [glMr(p * 2 - 1), glMr(p * 2)], link: p < pages || loop ? `<https://gitlab.com/api/v4/projects/42/merge_requests?page=${next}>; rel="next"` : undefined };
      },
    },
    { baseUrl: "https://gitlab.com/api/v4" },
  );
}

function bitbucket(pages: number) {
  return mockFetch(
    {
      "GET /repositories/ws/app/pullrequests": ({ path }: { path: string }) => {
        const p = page(path);
        return { body: { values: [bbPr(p * 2 - 1), bbPr(p * 2)], next: p < pages ? `https://api.bitbucket.org/2.0/repositories/ws/app/pullrequests?page=${p + 1}` : undefined } };
      },
    },
    { baseUrl: "https://api.bitbucket.org/2.0" },
  );
}

describe("listChanges pages to the end with max: Infinity", () => {
  it(`GitLab: ${PAGES} pages, past the 20-page client cap`, async () => {
    const all = await new GitLabHost(GL, "t", { fetch: gitlab(PAGES) }).listChanges({ state: "open", target: "main", max: Infinity });
    expect(all).toHaveLength(PAGES * 2);
    expect(all.at(-1)!.id).toBe(PAGES * 2);
  });

  it(`Bitbucket: ${PAGES} pages, past the 20-page client cap`, async () => {
    const all = await new BitbucketHost(BB, "t", { fetch: bitbucket(PAGES) }).listChanges({ state: "open", target: "main", max: Infinity });
    expect(all).toHaveLength(PAGES * 2);
  });

  it(`GitHub: ${PAGES} pages, past the 10-page client cap`, async () => {
    const f = mockFetch(
      {
        "GET /repos/acme/app/pulls": ({ path }: { path: string }) => {
          const p = page(path);
          return { body: [ghPr(p * 2 - 1), ghPr(p * 2)], link: p < PAGES ? `<https://api.github.com/repos/acme/app/pulls?page=${p + 1}>; rel="next"` : undefined };
        },
      },
      { baseUrl: "https://api.github.com" },
    );
    const all = await new GitHubHost(GH, "t", { fetch: f as never }).listChanges({ state: "open", target: "main", max: Infinity });
    expect(all).toHaveLength(PAGES * 2);
  });

  it("fails instead of returning part of a list that never ends", async () => {
    await expect(new GitLabHost(GL, "t", { fetch: gitlab(PAGES, true) }).listChanges({ state: "open", max: Infinity })).rejects.toThrow(/did not end/);
  });

  it("keeps a finite max and the client's page cap as before", async () => {
    const f = gitlab(PAGES);
    const some = await new GitLabHost(GL, "t", { fetch: f }).listChanges({ state: "open", max: 5 });
    expect(some).toHaveLength(5);
    expect(f.calls).toHaveLength(3);
    const capped = await new GitLabHost(GL, "t", { fetch: gitlab(PAGES) }).listChanges({ state: "open", max: 1000 });
    expect(capped).toHaveLength(40); // 20 pages, the client's cap, as before
  });
});
