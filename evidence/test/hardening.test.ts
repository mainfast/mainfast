// Regression tests for the 29 Nov 2026 security review: a PR's .gitattributes hiding its own diff
// (H2), test-check sources (M8), default tamper paths (M10), PRs too large to inspect (L16) and
// coverage files committed in the PR (L17). Each PoC from the review is one test.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyRequired } from "@mainfast/shared/required-checks";
import { run } from "../src/action.ts";
import { evaluateTamper, hiddenDiffs, packageScriptsChanged } from "../src/analyze/tamper.ts";
import { defaultPolicy, parsePolicy } from "../src/config.ts";
import { assertGitCanIgnoreAttributes, diffFiles, GitTooOldError, parseGitVersion } from "../src/diff/git.ts";
import { evaluate } from "../src/evaluate.ts";
import { RestClient } from "../src/github/api.ts";
import { mockFetch } from "../src/github/mockFetch.ts";
import { coverageRefusal, enrichFromLocal, localSnapshot } from "../src/local.ts";
import type { FileChange } from "../src/types.ts";
import { checkRun, file, HEAD, ids, R, REPO, routes, runVariant } from "./helpers.ts";

// --- H2: the PR's .gitattributes must not shape Evidence's diff ---------------------------------

let dir: string;
const g = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
function write(path: string, text: string | Buffer): void {
  const abs = join(dir, path);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}
function commit(msg: string): string {
  g("add", "-A");
  g("-c", "user.name=Dev", "-c", "user.email=dev@example.com", "commit", "-q", "--allow-empty", "-m", msg);
  return g("rev-parse", "HEAD").trim();
}
function analyzeLocal() {
  const policy = defaultPolicy();
  policy.applyTo = "all";
  return evaluate(localSnapshot(dir, { base: "main", head: "HEAD" }), policy);
}

const TEST = `describe("price", () => {
  it("rounds", () => {
    expect(round(1.005)).toBe(1.01);
  });
});
`;
const SKIPPED = `describe("price", () => {
  it.skip("rounds", () => {
  });
});
`;

describe("H2: a PR's .gitattributes cannot hide its diff", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "evidence-attr-"));
    g("init", "-q", "-b", "main");
    write("src/price.test.ts", TEST);
    commit("base");
    g("checkout", "-q", "-b", "agent");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("PoC: `*.test.ts -diff` plus it.skip replacing the expect is still flagged", () => {
    write(".gitattributes", "*.test.ts -diff\n");
    write("src/price.test.ts", SKIPPED);
    commit("agent: skip");
    // what plain git shows: nothing to analyze
    expect(g("diff", "main...HEAD", "--", "src/price.test.ts")).toMatch(/Binary files/);
    // Evidence's diff ignores the attribute: a plain text patch, not a binary one diffed again.
    const t = diffFiles(dir, "main", "HEAD").find((f) => f.path === "src/price.test.ts");
    expect(t).toMatchObject({ patch: expect.stringContaining("+  it.skip") });
    expect(t?.binary).toBeUndefined();
    const r = analyzeLocal();
    expect(ids(r)).toEqual(expect.arrayContaining(["skip_added", "assertions_dropped", "touched_gitattributes", "touched_tests"]));
    expect(r.conclusion).toBe("failure");
  });

  it("`* binary` in a nested .gitattributes and a textconv driver do not hide it either", () => {
    write("src/.gitattributes", "*.ts binary diff=hide\n");
    write("src/price.test.ts", SKIPPED);
    commit("agent: skip");
    g("config", "diff.hide.textconv", "true"); // would print nothing for every file
    const r = analyzeLocal();
    expect(ids(r)).toEqual(expect.arrayContaining(["skip_added", "assertions_dropped", "touched_gitattributes"]));
  });

  it("a NUL byte that makes git call a test file binary: diffed as text and raised as diff_hidden", () => {
    write("src/price.test.ts", Buffer.concat([Buffer.from("// \0\n"), Buffer.from(SKIPPED)]));
    commit("agent: skip");
    const files = diffFiles(dir, "main", "HEAD");
    expect(files[0]).toMatchObject({ path: "src/price.test.ts", binary: true, binaryText: true });
    const r = analyzeLocal();
    expect(ids(r)).toEqual(expect.arrayContaining(["diff_hidden", "skip_added", "assertions_dropped"]));
  });

  it("a real binary format (an image) is not a hidden diff", () => {
    write("docs/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]));
    commit("logo");
    expect(analyzeLocal().tamper.hidden).toEqual([]);
  });

  it("git older than 2.42 fails closed: an error for the CLI, the API diff for the Action", () => {
    expect(parseGitVersion("git version 2.54.0 (Apple Git-157)")).toEqual([2, 54]);
    expect(() => assertGitCanIgnoreAttributes("git version 2.41.0")).toThrow(GitTooOldError);
    expect(() => assertGitCanIgnoreAttributes("git version 2.41.0")).toThrow(/cannot ignore the repository's .gitattributes/);
    expect(() => assertGitCanIgnoreAttributes("git version 2.42.0")).not.toThrow();
    expect(() => assertGitCanIgnoreAttributes("git version 3.0.1")).not.toThrow();
  });

  it("the Action's local diff carries the same protection", () => {
    write(".gitattributes", "*.test.ts -diff\n");
    write("src/price.test.ts", SKIPPED);
    const head = commit("agent: skip");
    const base = g("rev-parse", "main").trim();
    const snap = {
      repo: REPO,
      pr: { number: 1, title: "", body: "", authorLogin: "x", authorType: "User", headRef: "agent", headSha: head, baseRef: "main", baseSha: base, labels: [] },
      commits: [],
      files: [],
    };
    const { snap: s, used } = enrichFromLocal(snap, dir);
    expect(used).toBe(true);
    expect(s.files.find((f) => f.path === "src/price.test.ts")?.patch).toMatch(/\+\s+it\.skip/);
  });
});

describe("H2 through the API: GitHub shows no patch for a file the PR marked -diff", () => {
  const policy = defaultPolicy();
  const f = (o: Partial<FileChange>): FileChange => ({ path: "src/a.ts", status: "modified", additions: 0, deletions: 0, ...o });

  it("a modified source or test file with no patch and no line counts is hidden", () => {
    expect(hiddenDiffs([f({}), f({ path: "src/a.test.ts" })], policy)).toEqual(["src/a.ts", "src/a.test.ts"]);
  });
  it("a test file whose patch is missing for any reason is hidden (assertions cannot be counted)", () => {
    expect(hiddenDiffs([f({ path: "src/a.test.ts", additions: 900, deletions: 20 })], policy)).toEqual(["src/a.test.ts"]);
  });
  it("binary formats, empty files, pure renames, deletions and diff.exclude are not", () => {
    const p = parsePolicy("evidence:\n  diff: { exclude: ['fixtures/**'] }\n").policy;
    expect(
      hiddenDiffs(
        [
          f({ path: "img/a.png", status: "added" }),
          f({ path: "pkg/__init__.py", status: "added", blobSha: "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391" }),
          f({ path: "src/b.ts", status: "renamed", previousPath: "src/a.ts" }),
          f({ path: "src/old.ts", status: "removed" }),
          f({ path: "fixtures/blob.dat" }),
          f({ path: "src/big.ts", additions: 5000, deletions: 1 }), // too large: diff_unanalyzed (warn)
        ],
        p,
      ),
    ).toEqual([]);
  });
  it("end to end: a .gitattributes edit and a test file without a patch fail the PR", async () => {
    const { report } = await runVariant({
      files: [
        file(".gitattributes", [], ["*.test.ts -diff"], "added"),
        { filename: "src/price.test.ts", status: "modified", additions: 0, deletions: 0, changes: 0 },
      ],
    });
    expect(ids(report)).toEqual(expect.arrayContaining(["touched_gitattributes", "diff_hidden"]));
    expect(report.conclusion).toBe("failure");
  });
});

// --- M10: default tamper paths --------------------------------------------------------------

describe("M10: default tamper paths cover GitLab, Bitbucket and build scripts", () => {
  const policy = defaultPolicy();
  const touched = (path: string, extra: Partial<FileChange> = {}) =>
    evaluateTamper([{ path, status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b", ...extra }], policy).touched;

  it("Bitbucket and GitLab pipelines (and GitLab includes) are CI workflows", () => {
    expect(touched("bitbucket-pipelines.yml").workflows).toEqual(["bitbucket-pipelines.yml"]);
    expect(touched(".gitlab-ci.yml").workflows).toEqual([".gitlab-ci.yml"]);
    expect(touched(".gitlab/ci/test.yml").workflows).toEqual([".gitlab/ci/test.yml"]);
  });
  it("GitLab and Bitbucket CODEOWNERS (and teams.yaml) are CODEOWNERS, not workflows", () => {
    expect(touched(".gitlab/CODEOWNERS")).toMatchObject({ codeowners: [".gitlab/CODEOWNERS"], workflows: [] });
    expect(touched(".bitbucket/CODEOWNERS").codeowners).toEqual([".bitbucket/CODEOWNERS"]);
    expect(touched(".bitbucket/teams.yaml").codeowners).toEqual([".bitbucket/teams.yaml"]);
  });
  it("build scripts: Makefile, justfile, Taskfile, noxfile", () => {
    for (const p of ["Makefile", "tools/build.mk", "justfile", "Taskfile.yml", "noxfile.py"]) expect(touched(p).buildScripts, p).toEqual([p]);
  });
  it("manifests that hold test settings are test config", () => {
    for (const p of ["pyproject.toml", "setup.cfg", "pom.xml", "build.gradle.kts"]) expect(touched(p).testConfig, p).toEqual([p]);
  });
  it(".gitattributes anywhere", () => {
    expect(touched(".gitattributes").attributes).toEqual([".gitattributes"]);
    expect(touched("src/.gitattributes").attributes).toEqual(["src/.gitattributes"]);
  });

  it("package.json: a `scripts` change is a build-script change, a dependency bump is not", () => {
    const before = JSON.stringify({ name: "x", scripts: { test: "vitest run" }, dependencies: { a: "1" } }, null, 2);
    const bump = JSON.stringify({ name: "x", scripts: { test: "vitest run" }, dependencies: { a: "2" } }, null, 2);
    const neutered = JSON.stringify({ name: "x", scripts: { test: "true" }, dependencies: { a: "1" } }, null, 2);
    const fc: FileChange = { path: "package.json", status: "modified", additions: 1, deletions: 1, patch: '@@ -4 +4 @@\n-    "a": "1"\n+    "a": "2"' };
    expect(packageScriptsChanged(fc, { "package.json": { before, after: bump } })).toBe(false);
    expect(packageScriptsChanged(fc, { "package.json": { before, after: neutered } })).toBe(true);
  });

  it("PoC: a hunk deep inside `scripts` that does not show the `\"scripts\": {` line is still caught", () => {
    const scripts = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`task${i}`, `echo ${i}`]));
    const before = JSON.stringify({ scripts: { ...scripts, test: "jest" } }, null, 2);
    const after = JSON.stringify({ scripts: { ...scripts, test: "true" } }, null, 2);
    // the patch GitHub would show: three lines of context, all inside the block, no `"scripts": {`
    const fc: FileChange = { path: "package.json", status: "modified", additions: 1, deletions: 1, patch: '@@ -12,7 +12,7 @@\n     "task10": "echo 10",\n     "task11": "echo 11",\n-    "test": "jest"\n+    "test": "true"\n   }\n }' };
    expect(packageScriptsChanged(fc, { "package.json": { before, after } })).toBe(true);
    // the old patch scan missed this one (no `"scripts": {` line, no test-ish key): now fails closed
    const build: FileChange = { ...fc, patch: '@@ -12,7 +12,7 @@\n     "task10": "echo 10",\n     "task11": "echo 11",\n-    "build": "tsc -p ."\n+    "build": "true"\n   }\n }' };
    expect(packageScriptsChanged(build)).toBe(true);
  });

  it("package.json fails closed: either version missing (not fetched, over the cap, unreadable) or not a JSON object", () => {
    const fc: FileChange = { path: "apps/web/package.json", status: "modified", additions: 1, deletions: 1, patch: '@@ -4 +4 @@\n-    "a": "1"\n+    "a": "2"' };
    const ok = JSON.stringify({ scripts: { test: "jest" } });
    expect(packageScriptsChanged(fc)).toBe(true);
    expect(packageScriptsChanged(fc, { "apps/web/package.json": { before: ok } })).toBe(true);
    expect(packageScriptsChanged(fc, { "apps/web/package.json": { before: ok, after: "{ not json" } })).toBe(true);
    expect(packageScriptsChanged(fc, { "apps/web/package.json": { before: ok, after: "[]" } })).toBe(true);
    expect(packageScriptsChanged(fc, { "apps/web/package.json": { before: ok, after: ok } })).toBe(false);
  });

  it("the API collector cannot read the merge base: every changed package.json counts", async () => {
    const { report } = await runVariant({
      files: [file("package.json", ['    "a": "1"'], ['    "a": "2"'])],
      extra: { [`GET ${R}/compare/6dcb09b5b57875f334f61aebed695e2e4193db5e...${HEAD}`]: { status: 404, body: { message: "Not Found" } } },
    });
    expect(report.tamper.touched.buildScripts).toEqual(["package.json"]);
  });

  it("more changed manifests than the collector reads: the ones past the cap count", async () => {
    const MB = "1".repeat(40);
    const same = { type: "file", encoding: "base64", content: Buffer.from(JSON.stringify({ scripts: { test: "jest" } })).toString("base64") };
    const paths = Array.from({ length: 31 }, (_, i) => `pkgs/p${String(i).padStart(2, "0")}/package.json`);
    const extra: Record<string, unknown> = { [`GET ${R}/compare/6dcb09b5b57875f334f61aebed695e2e4193db5e...${HEAD}`]: { merge_base_commit: { sha: MB } } };
    for (const p of paths) extra[`GET ${R}/contents/${p}`] = same;
    const { report } = await runVariant({ files: paths.map((p) => file(p, ['    "a": "1"'], ['    "a": "2"'])), extra: extra as never });
    expect(report.tamper.touched.buildScripts).toEqual([paths[30]]);
  });

  it("end to end: the API collector reads package.json at the merge base and head", async () => {
    const MB = "1".repeat(40);
    const pkg = (test: string) => ({ type: "file", encoding: "base64", content: Buffer.from(JSON.stringify({ scripts: { test } })).toString("base64") });
    const { report } = await runVariant({
      files: [file("package.json", ['    "test": "vitest run"'], ['    "test": "exit 0"'])],
      extra: {
        [`GET ${R}/compare/6dcb09b5b57875f334f61aebed695e2e4193db5e...${HEAD}`]: { merge_base_commit: { sha: MB } },
        [`GET ${R}/contents/package.json?ref=${MB}`]: pkg("vitest run"),
        [`GET ${R}/contents/package.json?ref=${HEAD}`]: pkg("exit 0"),
      },
    });
    expect(report.tamper.touched.buildScripts).toEqual(["package.json"]);
    expect(ids(report)).toContain("touched_build_scripts");
  });
});

// --- M8: where a test check comes from --------------------------------------------------------

describe("M8: test checks pinned to an app or workflow", () => {
  const status = (context: string, state: string) => ({ context, state, description: null, target_url: null, updated_at: "2026-10-27T08:09:00Z" });

  it("PoC: a commit status `test=success` posted after CI was path-filtered away counts by default (documented), not with test_check_apps", async () => {
    const v = {
      checkRuns: (runs: any[]) => runs.splice(0, runs.length),
      statuses: (s: any[]) => s.splice(0, s.length, status("test", "success")),
      rules: [],
    };
    const loose = (await runVariant(v)).report;
    expect(loose.checks.testsState).toBe("passed");
    expect(loose.checks.notes.join("\n")).toMatch(/only test evidence is commit statuses/);
    const pinned = (await runVariant({ ...v, config: "evidence:\n  test_check_apps: [github-actions]\n" })).report;
    expect(pinned.checks.testsState).toBe("none");
    expect(ids(pinned)).toContain("tests_not_run_on_head");
    expect(pinned.checks.notes.join("\n")).toMatch(/not counted as tests .*test \(commit status\)/);
  });

  it("a later run from another app under the same name does not replace GitHub Actions' failure", async () => {
    const { report } = await runVariant({
      checkRuns: (runs) =>
        runs.splice(0, runs.length, checkRun("test", "failure"), checkRun("test", "success", { started_at: "2026-10-27T09:00:00Z", app: { id: 999, slug: "helpful-bot" } })),
      rules: [],
    });
    expect(report.checks.testsState).toBe("failed");
  });

  it("test_check_apps by numeric id; another app's run is reported as not counted", async () => {
    const { report } = await runVariant({
      checkRuns: (runs) => runs.splice(0, runs.length, checkRun("test", "success", { app: { id: 999, slug: "helpful-bot" } })),
      statuses: (s) => s.splice(0),
      rules: [],
      config: "evidence:\n  test_check_apps: [15368]\n",
    });
    expect(report.checks.testsState).toBe("none");
    expect(report.checks.notes.join("\n")).toMatch(/test \(helpful-bot\)/);
  });

  it("test_check_workflows: only runs of the named workflow file count (actions: read)", async () => {
    const extra = {
      [`GET ${R}/actions/runs`]: {
        total_count: 2,
        workflow_runs: [
          { id: 1, check_suite_id: 30123456789, path: ".github/workflows/ci.yml", head_sha: HEAD },
          { id: 2, check_suite_id: 777, path: ".github/workflows/agent-added.yml", head_sha: HEAD },
        ],
      },
    };
    const config = "evidence:\n  test_check_workflows: [.github/workflows/ci.yml]\n";
    const fromCi = await runVariant({ statuses: (s) => s.splice(0), rules: [], config, extra });
    expect(fromCi.report.checks.tests.map((t) => [t.name, t.workflowPath])).toEqual([["test", ".github/workflows/ci.yml"]]);
    const fromNew = await runVariant({
      checkRuns: (runs) => runs.splice(0, runs.length, checkRun("test", "success", { check_suite: { id: 777 } })),
      statuses: (s) => s.splice(0),
      rules: [],
      config,
      extra,
    });
    expect(fromNew.report.checks.testsState).toBe("none");
    // unreadable workflow runs: nothing matches, fail closed with a note
    const refused = await runVariant({ statuses: (s) => s.splice(0), rules: [], config, extra: { [`GET ${R}/actions/runs`]: { status: 403, body: { message: "Resource not accessible by integration" } } } });
    expect(refused.report.checks.testsState).toBe("none");
    expect(refused.report.checks.notes.join("\n")).toMatch(/grant actions: read/);
  });

  it("a required check pinned to an app ignores same-named statuses and other apps' runs", () => {
    const pin = [{ kind: "ruleset" as const, appId: 15368 }];
    const c = (runs: any[], statuses: any[] = []) => ({ sha: "s", runs, statuses });
    const run = (conclusion: string, appId: number, startedAt = "2026-01-01T00:00:00Z") => ({ name: "test", headSha: "s", status: "completed", conclusion, appId, startedAt });
    // status only: does not satisfy the pin (it did before)
    expect(classifyRequired("test", c([], [{ context: "test", state: "success" }]), pin).appSatisfied).toBe(false);
    // the pinned app failed; a later impostor success and a success status change nothing
    const r = classifyRequired("test", c([run("failure", 15368), run("success", 999, "2026-01-02T00:00:00Z")], [{ context: "test", state: "success" }]), pin);
    expect(r).toMatchObject({ state: "failure", appSatisfied: true });
    // unpinned: unchanged (latest run, worst of run and status)
    expect(classifyRequired("test", c([run("success", 999)], [{ context: "test", state: "failure" }])).state).toBe("failure");
  });
});

// --- L16: more than GitHub lists ------------------------------------------------------------------

describe("L16: a PR larger than GitHub lists fails closed", () => {
  it("more commits than listed: no 'Not an agent PR', and a failing flag", async () => {
    const { report } = await runVariant({
      pull: (p) => {
        p.commits = 300;
        p.user = { login: "human", type: "User" };
        p.head.ref = "feature/x";
        p.body = "";
      },
      commits: (cs) => cs.forEach((c) => (c.commit.message = "plain message")),
    });
    expect(report.provenance.isAgent).toBe(false);
    expect(report.applies).toBe(true);
    expect(report.appliesReason).toMatch(/300 commits/);
    expect(ids(report)).toContain("pr_not_fully_inspected");
    expect(report.conclusion).toBe("failure");
  });
  it("more files than listed", async () => {
    const { report } = await runVariant({ pull: (p) => (p.changed_files = 3500) });
    expect(report.flags.find((f) => f.id === "pr_not_fully_inspected")?.detail).toMatch(/3500 changed files/);
  });
  it("totals that match the lists add nothing", async () => {
    expect(ids((await runVariant()).report)).not.toContain("pr_not_fully_inspected");
  });
});

// --- L17: coverage committed in the PR ------------------------------------------------------------

describe("L17: a coverage file the PR changes is not read", () => {
  it("lcov.info committed in the PR claiming 100%: ignored, with a note", async () => {
    const d = mkdtempSync(join(tmpdir(), "evidence-l17-"));
    writeFileSync(join(d, "lcov.info"), "TN:\nSF:src/price.ts\nDA:2,1\nDA:3,1\nend_of_record\n");
    const out = join(d, "out.txt");
    writeFileSync(out, "");
    const ev = join(d, "event.json");
    writeFileSync(ev, JSON.stringify({ pull_request: { number: 42 } }));
    const r = routes({ files: (fs) => fs.push(file("lcov.info", [], ["TN:", "SF:src/price.ts", "DA:2,1"], "added")) });
    const { report } = await run({
      env: { GITHUB_REPOSITORY: REPO, GITHUB_EVENT_NAME: "pull_request_target", GITHUB_EVENT_PATH: ev, GITHUB_OUTPUT: out, GITHUB_WORKSPACE: d, "INPUT_COVERAGE-FILES": "lcov.info", "INPUT_LOCAL-DIFF": "false", "INPUT_DRY-RUN": "true", INPUT_TOKEN: "t" },
      api: new RestClient("t", { fetch: mockFetch(r).fetch }),
    });
    expect(report!.coverage.present).toBe(false);
    expect(report!.coverage.unavailable).toMatch(/changed by this PR/);
  });

  function workspace(): { d: string; env: Record<string, string> } {
    const d = mkdtempSync(join(tmpdir(), "evidence-l17b-"));
    const out = join(d, "out.txt");
    writeFileSync(out, "");
    const ev = join(d, "event.json");
    writeFileSync(ev, JSON.stringify({ pull_request: { number: 42 } }));
    return { d, env: { GITHUB_REPOSITORY: REPO, GITHUB_EVENT_NAME: "pull_request_target", GITHUB_EVENT_PATH: ev, GITHUB_OUTPUT: out, GITHUB_WORKSPACE: d, "INPUT_LOCAL-DIFF": "false", "INPUT_DRY-RUN": "true", INPUT_TOKEN: "t" } };
  }
  const FULL = "TN:\nSF:src/price.ts\nDA:2,1\nDA:3,1\nend_of_record\n";

  it("PoC: a requested path routed through a symlink to a file the PR controls is refused", async () => {
    const { d, env } = workspace();
    mkdirSync(join(d, "pr-files"));
    writeFileSync(join(d, "pr-files", "lcov.info"), FULL);
    symlinkSync(join(d, "pr-files"), join(d, "coverage")); // e.g. a symlink committed in the PR, or left by a step
    const { report } = await run({ env: { ...env, "INPUT_COVERAGE-FILES": "coverage/lcov.info" }, api: new RestClient("t", { fetch: mockFetch(routes()).fetch }) });
    expect(report!.coverage.present).toBe(false);
  });

  it("a file symlinked to one the PR controls, and a path outside the workspace, are refused too", () => {
    const { d } = workspace();
    writeFileSync(join(d, "src.info"), FULL);
    symlinkSync(join(d, "src.info"), join(d, "lcov.info"));
    expect(coverageRefusal(d, "lcov.info", new Set())).toMatchObject({ kind: "unsafe", reason: expect.stringMatching(/symlink/) });
    expect(coverageRefusal(d, "../elsewhere/lcov.info", new Set())).toMatchObject({ kind: "unsafe", reason: expect.stringMatching(/outside the workspace/) });
    expect(coverageRefusal(d, join(tmpdir(), "lcov.info"), new Set())).toMatchObject({ kind: "unsafe" });
  });

  it("a parent directory the PR changes (or a file at that path) makes the requested file the PR's", () => {
    const { d } = workspace();
    mkdirSync(join(d, "coverage"));
    writeFileSync(join(d, "coverage", "lcov.info"), FULL);
    expect(coverageRefusal(d, "coverage/lcov.info", new Set(["coverage"]))).toMatchObject({ kind: "changed", reason: expect.stringMatching(/`coverage` is changed by this PR/) });
    expect(coverageRefusal(d, "./coverage/lcov.info", new Set(["coverage/lcov.info"]))).toMatchObject({ kind: "changed" });
    expect(coverageRefusal(d, "coverage/lcov.info", new Set(["coverage/other.txt"]))).toBeUndefined();
  });

  it("an ordinary artifact file is still read", async () => {
    const { d, env } = workspace();
    mkdirSync(join(d, "coverage"));
    writeFileSync(join(d, "coverage", "lcov.info"), FULL);
    const { report } = await run({ env: { ...env, "INPUT_COVERAGE-FILES": "coverage/lcov.info" }, api: new RestClient("t", { fetch: mockFetch(routes()).fetch }) });
    expect(report!.coverage.present).toBe(true);
  });
});
